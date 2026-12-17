/**
 * Review (money reporting, B2/B3): the Budget page's "Committed to work" tile says "N finished
 * clips and reservations", where N counts every settled reservation with a cost
 * (`budgetView`: `settledClips`). With a realistic presenter every paid step is a reservation
 * of its own: candidate faces, each keyframe, the voice sample, every spoken line (about a
 * cent each) and every generated clip; meanwhile the composition of a video with generated
 * clips settles at `localRenderCostMinor` (default 0) and is not counted. One finished video
 * is reported as many "finished clips", which is what B2/B3 compare against ("$30 for 12
 * finished clips", "$2.50 per finished clip across all attempts").
 */
import { afterEach, describe, expect, it } from 'vitest';
import { approveScript, draftScript, getRender, requestRender, setVideoRendererOverride } from '@/server/creative';
import { budgetView } from '@/server/measurement';
import { useTestDb } from '../helpers/db';
import { setupMondayMap, useSimulatorRenderer } from '../creative/helpers';
import { approvedSimulatedLook, settleJobs } from '../creative/presenter-helpers';

describe('review: one finished video is one finished clip on the Budget page', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('counts the finished video once, not every presenter step and spoken line', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const before = (await budgetView(m.ctx, '2026-12')).tiles!.settledClips;
    await approvedSimulatedLook(m);
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    await settleJobs(m);
    expect((await getRender(m.ctx, render.id))!.status).toBe('succeeded');

    const after = (await budgetView(m.ctx, '2026-12')).tiles!.settledClips;
    expect(after - before).toBe(1);
  }, 180_000);
});
