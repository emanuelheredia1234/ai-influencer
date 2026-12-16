import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs } from '@/db/schema';
import { getBudgetSummary } from '@/server/core';
import { approveScript, draftScript, getRender, requestRender, setVideoRendererOverride } from '@/server/creative';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from './helpers';

describe(`creative: two renders ask for the last $5 (F4, B6)${hasRealPostgres ? ' on real Postgres' : ''}`, () => {
  useTestDb({ postgres: true });
  afterEach(() => setVideoRendererOverride(null));

  it('one render reserves it and runs, the other is blocked with a budget hold; the balance never goes below zero', async () => {
    // A clip is assumed to cost $5 and exactly $5 is left this month.
    const m = await setupMondayMap({ fixedMinor: 9400, settings: { assumedClipCostMinor: 500 } });
    await useSimulatorRenderer();
    const a = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const b = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    expect((await getBudgetSummary(m.ctx))!.availableMinor).toBe(500);

    const results = await Promise.all([requestRender(m.ctx, a.id), requestRender(m.ctx, b.id)]);
    const ok = results.filter((r) => !r.blocked);
    const held = results.filter((r) => r.blocked);
    expect(ok).toHaveLength(1);
    expect(held).toHaveLength(1);
    expect(held[0]!.hold).toMatchObject({ code: 'insufficient', availableMinor: 0 });
    expect(held[0]!.render).toMatchObject({ status: 'blocked', costReservationId: null, jobId: null });

    const budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.availableMinor]).toEqual([500, 0]);
    const reservations = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)));
    expect(reservations).toHaveLength(1);

    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, ok[0]!.render.id))!.status).toBe('succeeded');
    expect((await getRender(m.ctx, held[0]!.render.id))!.status).toBe('blocked');
    const after = (await getBudgetSummary(m.ctx))!;
    expect([after.reservedMinor, after.spentMinor, after.availableMinor]).toEqual([0, 500, 0]);
    const renderJobs = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'render.run'))));
    expect(renderJobs).toHaveLength(1);
  });
});
