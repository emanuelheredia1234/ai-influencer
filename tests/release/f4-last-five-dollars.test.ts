/**
 * Release test F4: two jobs each request the last $5.
 * Expected: one reservation succeeds, the other gets a budget hold, the balance never goes
 * below zero (REQUIREMENTS F4, B6). With TEST_DATABASE_URL set this runs on real Postgres,
 * where the requests are truly concurrent transactions on separate connections.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs } from '@/db/schema';
import { approveBudget, getBudgetSummary, listReservations, reserveCost } from '@/server/core';
import { approveScript, draftScript, getRender, requestRender, setVideoRendererOverride } from '@/server/creative';
import { hasRealPostgres, useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { drainAll, setupMondayMap, useSimulatorRenderer } from '../creative/helpers';

attachTestDb({ postgres: true });
afterEach(() => setVideoRendererOverride(null));

const engine = hasRealPostgres ? 'real Postgres' : 'embedded Postgres';

describe(`release: F4 two jobs ask for the last $5 (${engine})`, () => {
  it('two renders: one reserves and runs, the other is held with nothing spent', async () => {
    // A clip is assumed to cost $5 and exactly $5 is left this month ($99 − $94 committed).
    const m = await setupMondayMap({ fixedMinor: 9400, settings: { assumedClipCostMinor: 500 } });
    await useSimulatorRenderer();
    const a = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const b = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    expect((await getBudgetSummary(m.ctx))!.availableMinor).toBe(500);

    const results = await Promise.all([requestRender(m.ctx, a.id), requestRender(m.ctx, b.id)]);
    const ran = results.filter((r) => !r.blocked);
    const held = results.filter((r) => r.blocked);
    expect(ran).toHaveLength(1);
    expect(held).toHaveLength(1);
    expect(held[0]!.hold).toMatchObject({ code: 'insufficient', availableMinor: 0 });
    expect(held[0]!.render).toMatchObject({ status: 'blocked', costReservationId: null, jobId: null });

    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, ran[0]!.render.id))!.status).toBe('succeeded');
    const after = (await getBudgetSummary(m.ctx))!;
    expect([after.reservedMinor, after.spentMinor, after.availableMinor]).toEqual([0, 500, 0]);
    expect(await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)))).toHaveLength(1);
    const renderJobs = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'render.run'))));
    expect(renderJobs).toHaveLength(1);
  });

  it('many requests at once for the last dollars never overdraw the month', async () => {
    const clock = fixedClock('2026-12-10T18:00:00.000Z');
    const { ctx } = await createTestWorkspace({ name: 'F4 load', now: clock.now });
    await approveBudget(ctx, { period: '2026-12', capMinor: 9900, fixedMinor: 9400 });
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        reserveCost(ctx, { taskKey: `render:f4-${i}`, purpose: `Clip ${i}`, estimateMaxMinor: 500, quote: { unitMinor: 500, units: 1 } }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const refused of results.filter((r) => !r.ok)) {
      expect(refused).toMatchObject({ ok: false, hold: { code: 'insufficient', availableMinor: 0 } });
    }
    const summary = (await getBudgetSummary(ctx))!;
    expect(summary).toMatchObject({ reservedMinor: 500, availableMinor: 0, overMinor: 0 });
    expect(summary.fixedMinor + summary.reservedMinor + summary.spentMinor + summary.aiMinor).toBeLessThanOrEqual(summary.capMinor);
    expect(await listReservations(ctx)).toHaveLength(1);
  });
});
