import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets, costReservations, creatives, jobs, ledgerEntries } from '@/db/schema';
import { getBudgetSummary, getJob, listAttention, pauseWorkspace, resumeWorkspace } from '@/server/core';
import {
  approveRender,
  approveScript,
  cancelRender,
  costsByCreative,
  createPresenterVersion,
  draftScript,
  getQualityReview,
  getRender,
  latestApprovedRender,
  requestRender,
  setVideoRendererOverride,
} from '@/server/creative';
import { MediaError } from '@/server/media';
import type { VideoRenderer } from '@/server/providers/video';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from './helpers';

async function approvedWorked(m: Awaited<ReturnType<typeof setupMondayMap>>) {
  const rev = await draftScript(m.ctx, m.worked.id);
  return approveScript(m.ctx, rev.id);
}

describe('creative: renders (B3, B6, R2, release 02)', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('renders an approved revision: reserves the quote, stores private assets, settles the cost and queues the quality check', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const rev = await approvedWorked(m);
    const { render, blocked } = await requestRender(m.ctx, rev.id);
    expect(blocked).toBe(false);
    expect(render).toMatchObject({ status: 'queued', creativeId: m.worked.id, scriptRevisionId: rev.id });
    expect(render.settings).toMatchObject({ attempt: 1, taskKey: `render:${rev.id}:1`, estimateMaxMinor: 250 });
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(250);
    // A second request while it is queued returns the same render.
    expect((await requestRender(m.ctx, rev.id)).render.id).toBe(render.id);

    await drainAll(m.ctx, m.clock);
    const done = (await getRender(m.ctx, render.id))!;
    expect(done).toMatchObject({ status: 'succeeded', actualCostMinor: 250, width: 1080, height: 1920 });
    expect(done.renderHash).toMatch(/^[0-9a-f]{64}$/);
    const files = await withSystem((tx) => tx.select().from(assets).where(and(eq(assets.workspaceId, m.ctx.workspaceId), eq(assets.kind, 'render'))));
    expect(files.map((f) => [f.id, f.publicOk])).toEqual([[done.videoAssetId, false]]);
    expect(done.captionsSrtAssetId && done.captionsVttAssetId && done.thumbnailAssetId).toBeTruthy();
    const budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.spentMinor]).toEqual([0, 250]);
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, done.costReservationId!)));
    expect(reservation).toMatchObject({ status: 'settled', actualMinor: 250, creativeId: m.worked.id, campaignId: m.campaign.id });

    // Quality check ran. A simulated clip in a real workspace can never be approved.
    const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    expect(review.status).toBe('blocked');
    expect(review.checklist.find((c) => c.key === 'real_render')!.status).toBe('fail');
    await expect(approveRender(m.ctx, render.id)).rejects.toMatchObject({ code: 'not_approved' });
    expect(await latestApprovedRender(m.ctx, m.worked.id)).toBeNull();

    const costs = await costsByCreative(m.ctx, { period: '2026-12' });
    expect(costs).toEqual([expect.objectContaining({ creativeId: m.worked.id, creativeCode: 'B01', costMinor: 250, attempts: 1, label: 'modeled' })]);
    expect(await costsByCreative(m.ctx, { period: '2026-11' })).toEqual([]);
  });

  it('refuses to render without an approved script, an approved presenter or while paused', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const draft = await draftScript(m.ctx, m.worked.id);
    await expect(requestRender(m.ctx, draft.id)).rejects.toMatchObject({ code: 'not_approved' });
    const rev = await approveScript(m.ctx, draft.id);

    await pauseWorkspace(m.ctx, 'Checking the offer.');
    await expect(requestRender(m.ctx, rev.id)).rejects.toMatchObject({ code: 'paused' });
    await resumeWorkspace(m.ctx);

    // A creative pointing at an unapproved character revision cannot be rendered.
    const v2 = await createPresenterVersion(m.ctx, m.nora.presenter.id, { appearance: 'Adult presenter, short gray hair.' });
    await m.ctx.db((tx) => tx.update(creatives).set({ presenterVersionId: v2.id }).where(eq(creatives.id, m.worked.id)));
    await expect(requestRender(m.ctx, rev.id)).rejects.toMatchObject({ code: 'not_approved' });
    expect(await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)))).toEqual([]);
  });

  it('a refused reservation leaves a blocked render with the hold code, and nothing is spent', async () => {
    // $99 cap, $97.50 committed: $1.50 left, a clip needs $2.50.
    const m = await setupMondayMap({ fixedMinor: 9750 });
    await useSimulatorRenderer();
    const rev = await approvedWorked(m);
    const { render, blocked, hold } = await requestRender(m.ctx, rev.id);
    expect(blocked).toBe(true);
    expect(hold).toMatchObject({ code: 'insufficient', availableMinor: 150 });
    expect(render).toMatchObject({ status: 'blocked', jobId: null, costReservationId: null, actualCostMinor: null });
    expect(render.settings.holdCode).toBe('insufficient');
    const item = (await listAttention(m.ctx)).find((a) => a.code === 'render_budget_hold');
    expect(item).toMatchObject({ kind: 'held', title: 'Render on hold: budget', actionHref: '/app/budget' });
    expect(item!.body).toContain('Nothing was spent');
    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, render.id))!.status).toBe('blocked');
    const budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.spentMinor, budget.availableMinor]).toEqual([0, 0, 150]);
    const renderJobs = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'render.run'))));
    expect(renderJobs).toEqual([]);
    // Asking again is a new attempt, and stays blocked while the money is not there.
    const again = await requestRender(m.ctx, rev.id);
    expect(again).toMatchObject({ blocked: true, render: { status: 'blocked', settings: expect.objectContaining({ attempt: 2 }) } });
  });

  it('a failed render still settles its actual cost (R2)', async () => {
    const m = await setupMondayMap();
    const failing: VideoRenderer = {
      id: 'local_ffmpeg',
      quote: (input) => ({ estimateMaxMinor: input.clipCount * input.assumedClipCostMinor, basis: 'Modeled.' }),
      render: async () => {
        throw Object.assign(new MediaError('render_failed', 'FFmpeg stopped with an error.'), { actualCostMinor: 180 });
      },
    };
    setVideoRendererOverride(failing);
    const rev = await approvedWorked(m);
    const { render } = await requestRender(m.ctx, rev.id);
    await drainAll(m.ctx, m.clock);
    const failed = (await getRender(m.ctx, render.id))!;
    expect(failed).toMatchObject({ status: 'failed', actualCostMinor: 180, error: 'FFmpeg stopped with an error.' });
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, failed.costReservationId!)));
    expect(reservation).toMatchObject({ status: 'settled', actualMinor: 180 });
    const ledger = await withSystem((tx) => tx.select().from(ledgerEntries).where(and(eq(ledgerEntries.workspaceId, m.ctx.workspaceId), eq(ledgerEntries.kind, 'production'))));
    expect(ledger.map((l) => l.amountMinor)).toEqual([-180]);
    expect((await getJob(m.ctx, failed.jobId!))!.status).toBe('failed');

    // Without a reported bill the attempt is settled at its quote, and the retry is a new attempt.
    setVideoRendererOverride({ ...failing, render: async () => Promise.reject(new MediaError('timeout', 'The render took too long.')) });
    const second = await requestRender(m.ctx, rev.id);
    expect(second.render.settings).toMatchObject({ attempt: 2, taskKey: `render:${rev.id}:2` });
    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, second.render.id))!).toMatchObject({ status: 'failed', actualCostMinor: 250 });
    expect((await getBudgetSummary(m.ctx))!.spentMinor).toBe(430);
    const costs = await costsByCreative(m.ctx);
    expect(costs[0]).toMatchObject({ costMinor: 430, attempts: 2, failedAttempts: 2 });
  });

  it('cancelling a queued render releases its reservation', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const rev = await approvedWorked(m);
    const { render } = await requestRender(m.ctx, rev.id);
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(250);
    const cancelled = await cancelRender(m.ctx, render.id);
    expect(cancelled.status).toBe('cancelled');
    const budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.spentMinor]).toEqual([0, 0]);
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, render.costReservationId!)));
    expect(reservation!.status).toBe('released');
    expect((await getJob(m.ctx, render.jobId!))!.status).toBe('cancelled');
    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, render.id))!.status).toBe('cancelled');
  });

  it('a render cancelled while running releases its reservation and stores nothing', async () => {
    const m = await setupMondayMap();
    const sim = await useSimulatorRenderer();
    let renderId = '';
    const interrupted: VideoRenderer = {
      ...sim,
      render: async () => {
        // A person cancels while FFmpeg runs; the renderer stops with `aborted`.
        expect((await cancelRender(m.ctx, renderId)).status).toBe('rendering');
        throw new MediaError('aborted', 'The render was cancelled.');
      },
    };
    setVideoRendererOverride(interrupted);
    const rev = await approvedWorked(m);
    const { render } = await requestRender(m.ctx, rev.id);
    renderId = render.id;
    await drainAll(m.ctx, m.clock);
    const after = (await getRender(m.ctx, render.id))!;
    expect(after).toMatchObject({ status: 'cancelled', videoAssetId: null });
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, render.costReservationId!)));
    expect(reservation!.status).toBe('released');
    expect((await getJob(m.ctx, render.jobId!))!.status).toBe('cancelled');
  });
});
