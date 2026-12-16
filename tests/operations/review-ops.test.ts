import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { decisions, events, simulatorRecords } from '@/db/schema';
import { getJob, listJobs } from '@/server/core';
import { listCampaigns } from '@/server/creative';
import { advancePreviewRun, pauseMarketing, resumeMarketing, runRetentionSweep, runWeeklyReview, scheduleWeeklyReview, startCampaignPreview, weeklyReview } from '@/server/operations';
import { registerAll } from '@/server/register';
import { useTestDb } from '../helpers/db';
import { drainWorkspace, setupPlanner } from './helpers';

describe('review: operations defects', () => {
  useTestDb({ postgres: true });

  it('O8: the retention sweep deletes page events older than the retention rule', async () => {
    registerAll();
    const m = await setupPlanner();
    const old = new Date('2023-01-01T00:00:00Z'); // far beyond any eventsDays setting (max 3650 is not the default)
    await withSystem((tx) =>
      tx.insert(events).values({ id: 'evt_review_old', workspaceId: m.ctx.workspaceId, type: 'pageview', clientEventId: 'review-old', occurredAt: old }),
    );
    await runRetentionSweep({ now: m.clock.now });
    const left = await withSystem((tx) => tx.select().from(events).where(eq(events.id, 'evt_review_old')));
    expect(left).toHaveLength(0);
  });

  it('O8: the retention sweep deletes old simulator records', async () => {
    registerAll();
    const m = await setupPlanner();
    const old = new Date('2023-01-01T00:00:00Z');
    await withSystem((tx) =>
      tx.insert(simulatorRecords).values({ id: 'sim_review_old', workspaceId: m.ctx.workspaceId, provider: 'payments', kind: 'checkout', key: 'review-old', createdAt: old, updatedAt: old }),
    );
    await runRetentionSweep({ now: m.clock.now });
    const left = await withSystem((tx) => tx.select().from(simulatorRecords).where(eq(simulatorRecords.id, 'sim_review_old')));
    expect(left).toHaveLength(0);
  });

  it('Q4/W3: a pause does not cost the owner the weekly review once work resumes', async () => {
    const m = await setupPlanner();
    await scheduleWeeklyReview(m.ctx);
    await pauseMarketing(m.ctx, 'Short break');
    await resumeMarketing(m.ctx);
    // The daily sweep is what keeps the review queued.
    await runRetentionSweep({ now: m.clock.now });
    const queued = await listJobs(m.ctx, { type: 'review.weekly', status: ['queued', 'running'], limit: 10 });
    expect(queued.length).toBeGreaterThan(0);
  });

  it('idempotency: the same coordinator tick delivered twice (at-least-once queue) creates one campaign', async () => {
    const m = await setupPlanner();
    const run = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    const job = (await getJob(m.ctx, run.lastJobId!))!;
    await Promise.allSettled([advancePreviewRun(m.ctx, job), advancePreviewRun(m.ctx, job)]);
    const campaigns = await listCampaigns(m.ctx);
    expect(campaigns).toHaveLength(1);
  });

  it('idempotency: a double-submitted "Build campaign preview" makes one campaign, not two', async () => {
    const m = await setupPlanner();
    const input = { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' as const };
    await Promise.all([startCampaignPreview(m.ctx, input), startCampaignPreview(m.ctx, input)]);
    await drainWorkspace(m.ctx, m.clock);
    expect(await listCampaigns(m.ctx)).toHaveLength(1);
  });

  it('Q4: the weekly review the owner decides on is the one that was stored (same rollback version)', async () => {
    const m = await setupPlanner();
    const stored = await runWeeklyReview(m.ctx);
    // Something changes after the job ran: a campaign now exists.
    await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    await drainWorkspace(m.ctx, m.clock);
    const shown = await weeklyReview(m.ctx); // what /app renders next to the Accept / Keep buttons
    const [row] = await withSystem((tx) => tx.select().from(decisions).where(eq(decisions.subjectId, stored.week)));
    expect(shown.rollback.ref).toBe(row!.rollbackRef);
  });
});
