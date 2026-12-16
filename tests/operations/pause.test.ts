import { describe, expect, it } from 'vitest';
import { BlockedError, ForbiddenError } from '@/lib/errors';
import { enqueueJob, getJob, listAttention, registerJobHandler, runPendingJobs } from '@/server/core';
import { getPreviewRun, pauseMarketing, pauseOverview, PAUSE_KEEPS, resumeMarketing, resumePreviewRun, startCampaignPreview } from '@/server/operations';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { drainWorkspace, setupPlanner } from './helpers';

describe('operations: pause control (W3)', () => {
  useTestDb({ postgres: true });

  it('cancels queued marketing jobs while an essential job still runs, and the preview can resume', async () => {
    const m = await setupPlanner();
    const essentialRuns: string[] = [];
    registerJobHandler('order.reconcile', async (job) => {
      essentialRuns.push(job.id);
      return { status: 'succeeded' };
    });

    const run = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    const { job: essential } = await enqueueJob(m.ctx, { type: 'order.reconcile', taskKey: 'order.reconcile:test', payload: { orderId: 'ord_test' } });
    expect((await pauseOverview(m.ctx)).queuedMarketing).toBe(1);

    await expect(pauseMarketing(asRole(m.ctx, 'editor'), 'Holiday')).rejects.toThrow(ForbiddenError);
    const result = await pauseMarketing(m.ctx, 'Holiday');
    expect(result).toMatchObject({ changed: true, cancelled: 1 });

    // The coordinator tick is cancelled; the essential job still runs.
    await runPendingJobs({ now: m.clock.now, workspaceId: m.ctx.workspaceId });
    expect(essentialRuns).toEqual([essential.id]);
    expect((await getJob(m.ctx, essential.id))!.status).toBe('succeeded');
    const paused = (await getPreviewRun(m.ctx, run.id))!;
    expect(paused.status).toBe('cancelled');
    expect(paused.canResume).toBe(true);
    expect(paused.stopReason).toMatch(/paused/);

    // While paused nothing new starts, and the overview says so.
    const overview = await pauseOverview(m.ctx);
    expect(overview).toMatchObject({ reason: 'Holiday', queuedMarketing: 0 });
    expect(PAUSE_KEEPS.join(' ')).toMatch(/Payment reconciliation.*Delivery.*Opt-outs.*Refunds/s);
    await expect(startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' })).rejects.toThrow(
      BlockedError,
    );
    await expect(resumePreviewRun(m.ctx, run.id)).rejects.toThrow(BlockedError);
    expect((await listAttention(m.ctx)).some((a) => a.code === 'workspace_paused')).toBe(true);

    expect(await resumeMarketing(m.ctx)).toEqual({ changed: true });
    await resumePreviewRun(m.ctx, run.id);
    await drainWorkspace(m.ctx, m.clock);
    expect((await getPreviewRun(m.ctx, run.id))!.status).toBe('ready');
  });

  it('asks a running coordinator to stop and records a cancelled draft as a stop, not a failure', async () => {
    const m = await setupPlanner();
    const run = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    // Run ticks until the drafts are queued, then pause before they run.
    await runPendingJobs({ now: m.clock.now, workspaceId: m.ctx.workspaceId, types: ['campaign.build_preview', 'offer.extract', 'source.import'], max: 1 });
    const mid = (await getPreviewRun(m.ctx, run.id))!;
    expect(mid.steps.find((s) => s.key === 'creative')!.state).toBe('running');
    await pauseMarketing(m.ctx, 'Stop for now');
    await runPendingJobs({ now: m.clock.now, workspaceId: m.ctx.workspaceId });
    const view = (await getPreviewRun(m.ctx, run.id))!;
    expect(view.status).toBe('cancelled');
    expect(view.canResume).toBe(true);
    await resumeMarketing(m.ctx);
    await resumePreviewRun(m.ctx, run.id);
    await drainWorkspace(m.ctx, m.clock);
    const done = (await getPreviewRun(m.ctx, run.id))!;
    expect(done.status).toBe('ready');
    expect(done.steps.every((s) => s.state === 'done')).toBe(true);
  });
});
