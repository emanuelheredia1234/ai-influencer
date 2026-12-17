/**
 * Review (correctness, money): a presenter request that was accepted, has a known provider
 * request id and is paid for must still be collected when its job next runs after the
 * generation's deadline, for example after a pause of more than 30 minutes or a worker outage.
 *
 * Design §6.6: "xAI documents no cancel; the generation finishes and is collected (it is paid)
 * but not composed until resume." The job checks `deadlineAt` before it polls
 * (presenter-generations.ts `pollStep`), so a clip whose result is waiting at the provider is
 * marked `unknown` without a single status check: the render is blocked, the owner is asked
 * whether a request it already knows exists, and the result may expire at the provider.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { pauseWorkspace, resumeWorkspace } from '@/server/core';
import { approveScript, draftScript, getRender, listPresenterGenerations, requestRender, setVideoRendererOverride } from '@/server/creative';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from '../creative/helpers';
import { approvedSimulatedLook, settleJobs } from '../creative/presenter-helpers';

describe('review: a submitted presenter request is polled after a long pause, not given up unseen', () => {
  useTestDb({ postgres: true });
  afterEach(() => setVideoRendererOverride(null));

  it('collects both clips (already sent, finished at the provider) when work resumes 31 minutes later', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    await approvedSimulatedLook(m, { voice: false });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    await drainAll(m.ctx, m.clock);
    // Sent and accepted; two seconds in, the provider is working on them (too late to cancel).
    m.clock.advance(2_000);
    const sent = await listPresenterGenerations(m.ctx, { renderId: render.id });
    expect(sent.map((g) => g.status)).toEqual(['submitted', 'submitted']);
    expect(sent.every((g) => Boolean(g.providerRequestId))).toBe(true);

    await pauseWorkspace(m.ctx, 'Long lunch.');
    m.clock.advance(31 * 60_000);
    await resumeWorkspace(m.ctx);
    await settleJobs(m);

    const after = await listPresenterGenerations(m.ctx, { renderId: render.id });
    // The request ids are known and the results are ready: poll, collect, settle.
    expect(after.map((g) => g.status)).toEqual(['succeeded', 'succeeded']);
    expect((await getRender(m.ctx, render.id))!.status).toBe('succeeded');
  }, 180_000);

  it('collects a submitted clip after a worker outage longer than the deadline (no pause involved)', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    await approvedSimulatedLook(m, { voice: false });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    await drainAll(m.ctx, m.clock);
    expect((await listPresenterGenerations(m.ctx, { renderId: render.id })).map((g) => g.status)).toEqual(['submitted', 'submitted']);

    // No worker ran for 31 minutes (a deploy, a crash). The first run afterwards must poll.
    m.clock.advance(31 * 60_000);
    await settleJobs(m);
    expect((await listPresenterGenerations(m.ctx, { renderId: render.id })).map((g) => g.status)).toEqual(['succeeded', 'succeeded']);
  }, 180_000);
});
