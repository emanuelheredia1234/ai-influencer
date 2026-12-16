/**
 * Review: after the seed, the real worker runs the demo's leftover jobs on the wall clock, and
 * real visitors read the sample on the wall clock (not on DEMO_NOW). The sample figures and the
 * Q3 queue must still be exactly the blueprint's.
 */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rowsOf, withSystem } from '@/db/client';
import { runPendingJobs, systemCtx, type Ctx } from '@/server/core';
import { PILOT_PERIOD, ensureDemoWorkspace } from '@/server/demo';
import { consoleTiles, dashboard, funnelTable } from '@/server/measurement';
import { ownerQueue } from '@/server/operations';
import { asRole } from '../helpers/factories';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb({ postgres: true });

// Three days after the sample ends, still December 2026.
const WALL = new Date('2026-12-19T12:00:00.000Z');
let ids: string[] = [];
let leftover: { type: string; status: string; run_at: string }[] = [];

beforeAll(async () => {
  const seeded = await ensureDemoWorkspace();
  ids = seeded.workspaceIds;
  leftover = rowsOf<{ type: string; status: string; run_at: string }>(
    await withSystem((tx) => tx.execute(sql`select type, status, run_at::text from jobs where status in ('queued','held','running')`)),
  );
  // The web process worker (RUN_WORKER=true) picks these up on the wall clock.
  for (let i = 0; i < 10; i++) {
    const ran = await runPendingJobs({ now: () => WALL, max: 500 });
    if (ran === 0) break;
  }
}, 240_000);

async function viewer(id: string): Promise<Ctx> {
  return asRole(await systemCtx(id, { now: () => WALL }), 'viewer');
}

describe('demo read on the wall clock after the worker ran', () => {
  it('lists the jobs left behind by the seed (informational)', () => {
    console.log('[review] leftover jobs after seed:', JSON.stringify(leftover));
    expect(Array.isArray(leftover)).toBe(true);
  });

  it('M5 headline and funnel still exact', async () => {
    const ctx = await viewer(ids[0]!);
    const c = (await dashboard(ctx, { period: PILOT_PERIOD })).currencies[0]!;
    expect(c.contributionMinor).toBe(13230);
    expect(c.paidOrders).toBe(18);
    expect(c.fullRefunds).toBe(1);
    const funnel = await funnelTable(ctx, { period: PILOT_PERIOD });
    expect(funnel.total).toMatchObject({ views: 24000, clicks: 500, sessions: 400, starts: 50, paid: 16, refunds: 1 });
  });

  it('Q2 tiles and the Q3 queue are still exactly the three sample rows', async () => {
    const ctx = await viewer(ids[0]!);
    const tiles = await consoleTiles(ctx);
    expect(tiles).toMatchObject({ linkedOrders: 16, paidOrders: 18, offersOnHold: 1 });
    const queue = await ownerQueue(ctx, { schedule: false });
    expect(queue.items.map((i) => i.chip + ' ' + i.title)).toEqual([
      'HELD Price mismatch',
      'REVIEW Next video test',
      'DONE Two orders left unassigned',
    ]);
  });
});
