/**
 * Review finding (budget, worker failure): a render whose worker dies mid-render (process
 * crash, container restart: the job's lease expires while the render row says `rendering`) is
 * never settled or released.
 *
 * The queue reclaims the expired lease and, because `render.run` has one attempt, fails the job.
 * Nothing tells creative: the render row stays `rendering` and its cost reservation stays
 * `active` forever, so the month's budget keeps the money locked (B6: "settle against actual
 * cost"; R2: "keep actual costs even for failed renders"). Worse, `requestRender` treats the
 * stuck row as in flight and keeps answering with it, and `cancelRender` sees the job as
 * already finished and leaves it alone: the creative can never be rendered again, and no UI
 * retries the failed job.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs, renders } from '@/db/schema';
import { getBudgetSummary } from '@/server/core';
import { approveScript, cancelRender, draftScript, getRender, requestRender, setVideoRendererOverride } from '@/server/creative';
import { useTestDb as attachTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from '../creative/helpers';

describe('flows/budget: a render whose worker died is settled or released, and can be redone', () => {
  attachTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('does not leave the render "rendering" with an active reservation after its job failed for good', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Crash studio' });
    await useSimulatorRenderer();
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    expect(render.status).toBe('queued');
    const reservedBefore = (await getBudgetSummary(m.ctx, '2026-12'))!.reservedMinor;
    expect(reservedBefore).toBeGreaterThan(0);

    // The worker claimed the job, marked the render as rendering, then the process died:
    // the job is `running` with an expired lease (exactly what runRenderJob leaves behind
    // between its "rendering" update and the renderer's answer).
    await withSystem(async (tx) => {
      await tx
        .update(jobs)
        .set({ status: 'running', attempts: 1, startedAt: m.clock.now(), lockedBy: 'dead-worker#1', lockedUntil: new Date('2000-01-01T00:00:00Z') })
        .where(eq(jobs.id, render.jobId!));
      await tx.update(renders).set({ status: 'rendering' }).where(eq(renders.id, render.id));
    });

    // The queue recovers the expired lease; with no attempts left the job fails for good.
    await drainAll(m.ctx, m.clock);
    const [job] = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, render.jobId!)));
    expect(job!.status).toBe('failed');

    const after = (await getRender(m.ctx, render.id))!;
    const [reservation] = await withSystem((tx) =>
      tx.select().from(costReservations).where(and(eq(costReservations.workspaceId, m.ctx.workspaceId), eq(costReservations.id, render.costReservationId!))),
    );
    const summary = (await getBudgetSummary(m.ctx, '2026-12'))!;
    const state = { render: after.status, reservation: reservation!.status, reservedMinor: summary.reservedMinor };
    // Either outcome is acceptable (settled at a known cost, or released); "still running with
    // money locked" is not.
    expect(state.render, JSON.stringify(state)).not.toBe('rendering');
    expect(state.reservation, JSON.stringify(state)).not.toBe('active');
    expect(state.reservedMinor, JSON.stringify(state)).toBe(0);

    // And the owner can render the creative again.
    await cancelRender(m.ctx, render.id).catch(() => undefined);
    const again = await requestRender(m.ctx, rev.id);
    expect(again.render.id).not.toBe(render.id);
  });
});
