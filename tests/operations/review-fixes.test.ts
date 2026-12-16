import { afterEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { decisions, events, previewRuns, simulatorRecords } from '@/db/schema';
import { getJob, listJobs, pauseWorkspace, resumeWorkspace } from '@/server/core';
import { listCampaigns, listPresenters } from '@/server/creative';
import {
  advancePreviewRun,
  decideWeeklyReview,
  ownerQueue,
  registerRetentionTask,
  retentionCoverage,
  runRetentionSweep,
  runWeeklyReview,
  scheduleWeeklyReview,
  startCampaignPreview,
  weeklyReview,
} from '@/server/operations';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { drainWorkspace, setupPlanner } from './helpers';

const OLD = new Date('2023-01-01T00:00:00Z');

describe('operations: fixes after review', () => {
  useTestDb({ postgres: true });
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('O8: the sweep keeps records inside the retention period and deletes only this workspace’s old ones', async () => {
    const m = await setupPlanner();
    const recent = new Date(m.clock.now().getTime() - 24 * 3600_000);
    await withSystem(async (tx) => {
      await tx.insert(events).values([
        { id: 'evt_fix_old', workspaceId: m.ctx.workspaceId, type: 'pageview', clientEventId: 'fix-old', occurredAt: OLD },
        { id: 'evt_fix_new', workspaceId: m.ctx.workspaceId, type: 'pageview', clientEventId: 'fix-new', occurredAt: recent },
      ]);
      await tx.insert(simulatorRecords).values([
        { id: 'sim_fix_old', workspaceId: m.ctx.workspaceId, provider: 'payments', kind: 'checkout', key: 'fix-old', createdAt: OLD, updatedAt: OLD },
        { id: 'sim_fix_new', workspaceId: m.ctx.workspaceId, provider: 'payments', kind: 'checkout', key: 'fix-new', createdAt: recent, updatedAt: recent },
      ]);
    });
    const result = await runRetentionSweep({ now: m.clock.now });
    expect(result.errors).toEqual([]);
    expect(result.purged['traffic.events']).toBeGreaterThanOrEqual(1);
    const ev = await withSystem((tx) => tx.select({ id: events.id }).from(events).where(eq(events.workspaceId, m.ctx.workspaceId)));
    expect(ev.map((r) => r.id)).toContain('evt_fix_new');
    expect(ev.map((r) => r.id)).not.toContain('evt_fix_old');
    const sims = await withSystem((tx) => tx.select({ id: simulatorRecords.id }).from(simulatorRecords).where(eq(simulatorRecords.workspaceId, m.ctx.workspaceId)));
    expect(sims.map((r) => r.id)).toContain('sim_fix_new');
    expect(sims.map((r) => r.id)).not.toContain('sim_fix_old');
  });

  it('O8: a purge registered by the owning domain replaces the built-in one, and Settings learns which rules are enforced', async () => {
    const m = await setupPlanner();
    await withSystem((tx) => tx.insert(events).values({ id: 'evt_fix_owned', workspaceId: m.ctx.workspaceId, type: 'pageview', clientEventId: 'fix-owned', occurredAt: OLD }));
    let called = 0;
    cleanups.push(registerRetentionTask('traffic.events', async () => ++called && 0));
    await runRetentionSweep({ now: m.clock.now });
    expect(called).toBeGreaterThan(0);
    const left = await withSystem((tx) => tx.select().from(events).where(eq(events.id, 'evt_fix_owned')));
    expect(left).toHaveLength(1); // the owner's purge decided, not the built-in one
    const coverage = Object.fromEntries(retentionCoverage().map((c) => [c.rule, c.enforcedBy]));
    expect(coverage).toMatchObject({ eventsDays: 'owning_domain', clicksDays: 'sweep', sessionsDays: 'sweep', customerEmailDays: 'not_enforced', paymentPayloadDays: 'not_enforced' });
  });

  it('idempotency: a redelivery under a new lease after a crash reuses the campaign the first delivery made', async () => {
    const m = await setupPlanner();
    const run = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    const job = (await getJob(m.ctx, run.lastJobId!))!;
    await advancePreviewRun(m.ctx, { ...job, attempts: 1, lockedBy: 'worker-a#1' });
    // Pretend the first delivery died before it queued its next tick: the run still points at this job.
    await withSystem((tx) => tx.update(previewRuns).set({ lastJobId: job.id }).where(eq(previewRuns.id, run.id)));
    await advancePreviewRun(m.ctx, { ...job, attempts: 2, lockedBy: 'worker-b#2' });
    expect(await listCampaigns(m.ctx)).toHaveLength(1);
    expect((await listPresenters(m.ctx)).length).toBe(1);
  });

  it('idempotency: a second preview with different choices is a new run', async () => {
    const m = await setupPlanner();
    const a = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    const same = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    const other = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:skeptic', primaryOutcome: 'sales' });
    expect(same.id).toBe(a.id);
    expect(other.id).not.toBe(a.id);
  });

  it('Q4/W3: the daily sweep alone re-queues a review a pause cancelled; nothing is queued while paused or once the week is stored', async () => {
    const m = await setupPlanner();
    await scheduleWeeklyReview(m.ctx);
    await pauseWorkspace(m.ctx, 'Short break');
    expect(await scheduleWeeklyReview(m.ctx)).toBeNull();
    await runRetentionSweep({ now: m.clock.now }); // while paused: nothing re-queued
    expect(await listJobs(m.ctx, { type: 'review.weekly', status: ['queued', 'running'], limit: 10 })).toHaveLength(0);
    await resumeWorkspace(m.ctx); // core directly: only the sweep brings the review back
    await runRetentionSweep({ now: m.clock.now });
    expect(await listJobs(m.ctx, { type: 'review.weekly', status: ['queued', 'running'], limit: 10 })).toHaveLength(1);
    await drainWorkspace(m.ctx, m.clock);
    const stored = await withSystem((tx) => tx.select().from(decisions).where(and(eq(decisions.workspaceId, m.ctx.workspaceId), eq(decisions.scope, 'weekly_review'))));
    expect(stored).toHaveLength(1);
  });

  it('Q4: before the job runs the review is marked live; afterwards the decision log records what was shown', async () => {
    const m = await setupPlanner();
    expect((await weeklyReview(m.ctx)).source).toBe('live');
    const stored = await runWeeklyReview(m.ctx);
    expect(stored.source).toBe('stored');
    await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    await drainWorkspace(m.ctx, m.clock);
    const shown = await weeklyReview(m.ctx);
    expect(shown.experiment).toEqual(stored.experiment);
    expect(shown.evidence).toEqual(stored.evidence);
    await decideWeeklyReview(m.ctx, shown.week, 'keep', 'Not this week');
    const after = await weeklyReview(m.ctx);
    expect(after.rollback).toEqual(shown.rollback);
    expect(after.experiment.uncertainty).toBe(shown.experiment.uncertainty); // the owner's note does not rewrite the proposal
    expect(after.decision?.decision).toMatch(/^Kept the current version instead of: /);
  });

  it('a viewer opening the queue queues nothing', async () => {
    const m = await setupPlanner();
    const before = (await listJobs(m.ctx, { limit: 500 })).length;
    await ownerQueue(asRole(m.ctx, 'viewer'));
    expect((await listJobs(m.ctx, { limit: 500 })).length).toBe(before);
    await ownerQueue(m.ctx);
    expect(await listJobs(m.ctx, { type: 'review.weekly', limit: 10 })).toHaveLength(1);
  });
});
