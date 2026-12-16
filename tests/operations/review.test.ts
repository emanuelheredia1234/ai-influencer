import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets, decisions, jobs, workspaces } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { ForbiddenError } from '@/lib/errors';
import { getJobByTaskKey, listActivity, registerJobHandler, runPendingJobs, upsertAttention } from '@/server/core';
import { grantRights, listRights } from '@/server/evidence';
import {
  decideWeeklyReview,
  isoWeek,
  nextSweepAt,
  ownerQueue,
  registerRetentionTask,
  runRetentionSweep,
  runWeeklyReview,
  scheduleRetentionSweep,
  weeklyReview,
} from '@/server/operations';
import { registerOperationsJobs } from '@/server/operations/jobs';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { OWNER_GRANT, setupPlanner } from './helpers';

describe('operations: owner queue, weekly review and retention (Q1–Q4, K2, O8)', () => {
  useTestDb({ postgres: true });

  it('puts every attention item in one queue with a chip and one action, plus the header tiles', async () => {
    const m = await setupPlanner();
    await upsertAttention(m.ctx, { kind: 'done', code: 'unassigned_orders', title: 'Two orders left unassigned', body: 'The ledger includes both paid orders.', actionLabel: 'Check attribution', actionHref: '/app/orders', dedupeKey: 'x:1' });
    await upsertAttention(m.ctx, { kind: 'review', code: 'next_video_test', title: 'Next video test', body: 'Review one new storyboard.', actionLabel: 'Open storyboard', actionHref: 'https://evil.example/', dedupeKey: 'x:2' });
    const queue = await ownerQueue(m.ctx);
    expect(queue.tilesError).toBeNull();
    expect(queue.tiles).not.toBeNull();
    const chips = queue.items.map((i) => i.chip);
    // Held first, then review, then done.
    expect(chips.indexOf('REVIEW')).toBeLessThan(chips.indexOf('DONE'));
    for (const item of queue.items) expect(item.action.href.startsWith('/')).toBe(true);
    expect(queue.items.find((i) => i.code === 'next_video_test')!.action).toEqual({ label: 'Open storyboard', href: '/app' });
    expect(queue.weekly?.questions.map((q) => q.question)).toEqual([
      'Can the app observe the sale?',
      'Did paid orders cover listed costs?',
      'Is there enough evidence to expand?',
    ]);
    // Opening the queue keeps the recurring work queued.
    const week = isoWeek(m.clock.now(), m.ctx.workspace.settings.timezone);
    expect(await getJobByTaskKey(m.ctx, `review.weekly:${week}`)).not.toBeNull();
    const sweeps = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.type, 'retention.sweep')));
    expect(sweeps).toHaveLength(1);
    await ownerQueue(m.ctx);
    expect(await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.type, 'retention.sweep')))).toHaveLength(1);
  });

  it('the weekly review presents one experiment with cost, evidence and a rollback, once per week', async () => {
    const m = await setupPlanner();
    const review = await weeklyReview(m.ctx);
    expect(review.week).toBe('2026-W50');
    expect(review.experiment.estimatedCostMinor).toBeGreaterThanOrEqual(0);
    expect(review.evidence.length).toBeGreaterThan(0);
    expect(review.rollback.description.length).toBeGreaterThan(0);
    expect(review.questions).toHaveLength(3);

    const first = await runWeeklyReview(m.ctx);
    await runWeeklyReview(m.ctx);
    const rows = await m.ctx.db((tx) => tx.select().from(decisions).where(eq(decisions.workspaceId, m.ctx.workspaceId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'weekly_review', subjectId: '2026-W50', decidedBy: 'ai', rollbackRef: first.rollback.ref });
    expect(first.decision?.decision).toMatch(/^Proposed: /);
    // Next week's review is queued.
    expect(await getJobByTaskKey(m.ctx, 'review.weekly:2026-W51')).not.toBeNull();

    await expect(decideWeeklyReview(asRole(m.ctx, 'editor'), '2026-W50', 'accept')).rejects.toThrow(ForbiddenError);
    await decideWeeklyReview(m.ctx, '2026-W50', 'keep', 'Not this week.');
    const after = await weeklyReview(m.ctx);
    expect(after.decision).toMatchObject({ decidedBy: m.user.id, reason: 'Not this week.' });
    expect(after.decision!.decision).toMatch(/^Kept the current version instead of: /);
    expect((await listActivity(m.ctx, { workflow: 'measurement' })).map((a) => a.action)).toEqual(expect.arrayContaining(['weekly_review.proposed', 'weekly_review.kept']));
  });

  it('the retention sweep expires grants in every workspace, runs registered purges and queues the next sweep', async () => {
    registerOperationsJobs();
    const m = await setupPlanner({ rights: false });
    const { grant, samples } = await grantRights(m.ctx, { kind: 'sample_pages', productId: m.product.id, pages: [4], ...OWNER_GRANT, expiresAt: new Date('2026-12-11T00:00:00Z') });
    expect(grant.status).toBe('active');
    expect(samples[0]!.publicOk).toBe(true);
    const seen: { workspaceId: string; events: string }[] = [];
    const unregister = registerRetentionTask('test.events', async (ctx, cutoffs) => {
      seen.push({ workspaceId: ctx.workspaceId, events: cutoffs.eventsDays.toISOString().slice(0, 10) });
      return 3;
    });
    try {
      m.clock.set('2026-12-12T02:00:00.000Z');
      const result = await runRetentionSweep({ now: m.clock.now });
      expect(result.expiredGrants).toBe(1);
      expect(result.purged['test.events']).toBeGreaterThanOrEqual(3);
      expect(seen.find((s) => s.workspaceId === m.ctx.workspaceId)?.events).toBe('2025-11-07');
      expect(result.nextRunAt.toISOString()).toBe('2026-12-13T03:00:00.000Z');
      expect(nextSweepAt(new Date('2026-12-12T03:30:00Z')).toISOString()).toBe('2026-12-13T03:00:00.000Z');
      const rights = await listRights(m.ctx, { productId: m.product.id });
      expect(rights.find((r) => r.id === grant.id)!.status).toBe('expired');
      // The sweep withdrew the sample page itself, not only the grant.
      const [sample] = await withSystem((tx) => tx.select().from(assets).where(eq(assets.id, samples[0]!.id)));
      expect(sample!.publicOk).toBe(false);
      expect((await listActivity(m.ctx, { workflow: 'system' })).some((a) => a.action === 'retention.swept')).toBe(true);
      const next = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.taskKey, 'system:retention.sweep:2026-12-13')));
      expect(next).toHaveLength(1);
      // The recurring commerce feed watch is queued when nobody else did.
      expect((await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.type, 'feed.watch')))).some((j) => j.workspaceId === m.ctx.workspaceId)).toBe(true);
    } finally {
      unregister();
    }
  });

  it('runs as an essential system job, also while a workspace is paused', async () => {
    registerOperationsJobs();
    const m = await setupPlanner();
    await withSystem((tx) => tx.update(workspaces).set({ pausedAt: m.clock.now(), pauseReason: 'test' }).where(eq(workspaces.id, m.ctx.workspaceId)));
    await scheduleRetentionSweep(m.clock.now());
    registerJobHandler('feed.watch', async () => ({ status: 'succeeded' }));
    const ran = await runPendingJobs({ now: m.clock.now, types: ['retention.sweep'] });
    expect(ran).toBe(1);
    const [sweep] = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.taskKey, 'system:retention.sweep:2026-12-10')));
    expect(sweep!.status).toBe('succeeded');
  });
});
