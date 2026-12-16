/**
 * Review finding (W3 pause × creative × budget): pausing the workspace while a render is queued
 * cancels its `render.run` job and releases the reservation (correct), but the render row stays
 * `queued` forever. After the owner resumes:
 *
 * - `requestRender` treats that row as in flight and answers with it, so no new render starts;
 * - `cancelRender` asks the queue to cancel the job, gets "already finished" and leaves the row
 *   `queued`;
 * - nothing re-queues it on resume.
 *
 * The creative cannot be rendered again after a pause.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { getBudgetSummary, pauseWorkspace, resumeWorkspace } from '@/server/core';
import { approveScript, cancelRender, draftScript, getRender, requestRender, setVideoRendererOverride } from '@/server/creative';
import { useTestDb as attachTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from '../creative/helpers';

describe('flows/budget: a render queued before a pause can be done after resume', () => {
  attachTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('pause → resume leaves the creative renderable', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Pause studio' });
    await useSimulatorRenderer();
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    expect(render.status).toBe('queued');

    await pauseWorkspace(m.ctx, 'Owner on holiday');
    // The reservation of the never-started job is released (W3 + B6) ...
    expect((await getBudgetSummary(m.ctx, '2026-12'))!.reservedMinor).toBe(0);
    await resumeWorkspace(m.ctx);
    await drainAll(m.ctx, m.clock);

    // ... but the render itself must not stay "queued" with no job behind it.
    const stuck = (await getRender(m.ctx, render.id))!;
    await cancelRender(m.ctx, render.id).catch(() => undefined);
    const again = await requestRender(m.ctx, rev.id);
    await drainAll(m.ctx, m.clock);
    const latest = (await getRender(m.ctx, again.render.id))!;
    const state = { firstAfterResume: stuck.status, secondRequestReturnedSameRow: again.render.id === render.id, latest: latest.status };
    expect(state.latest, JSON.stringify(state)).toBe('succeeded');
  });
});
