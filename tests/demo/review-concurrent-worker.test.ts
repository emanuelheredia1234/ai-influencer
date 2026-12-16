/**
 * Review: a job worker on the wall clock (`npm run worker`, or a second web process that
 * booted while this one seeds) runs alongside the seed. The seed's jobs are all due on the
 * wall clock (their dates are in the past), so that worker claims them. The figures must
 * still come out exactly.
 */
import { describe, expect, it } from 'vitest';
import { runPendingJobs, systemCtx } from '@/server/core';
import { DEMO_NOW, PILOT_PERIOD, ensureDemoWorkspace } from '@/server/demo';
import { budgetView, dashboard, funnelTable } from '@/server/measurement';
import { ownerQueue } from '@/server/operations';
import { asRole } from '../helpers/factories';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb({ postgres: true });

describe('seed with a wall-clock worker running', () => {
  it('still reproduces M5 / B2 / Q3 exactly', async () => {
    let done = false;
    let workerRan = 0;
    const worker = (async () => {
      while (!done) {
        try {
          workerRan += await runPendingJobs({ max: 20 });
        } catch {
          /* keep polling */
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    let seeded;
    try {
      seeded = await ensureDemoWorkspace();
    } finally {
      done = true;
      await worker;
    }
    console.log(`[review] wall-clock worker ran ${workerRan} demo jobs during the seed`);
    const ctx = asRole(await systemCtx(seeded.workspaceIds[0]!, { now: () => DEMO_NOW }), 'viewer');
    const c = (await dashboard(ctx, { period: PILOT_PERIOD })).currencies[0]!;
    const funnel = await funnelTable(ctx, { period: PILOT_PERIOD });
    const view = await budgetView(ctx, PILOT_PERIOD);
    const queue = await ownerQueue(ctx, { schedule: false });
    expect({
      contribution: c.contributionMinor,
      paid: c.paidOrders,
      refunds: c.fullRefunds,
      total: funnel.total && { views: funnel.total.views, clicks: funnel.total.clicks, sessions: funnel.total.sessions, starts: funnel.total.starts, paid: funnel.total.paid },
      tiles: view.tiles && { cap: view.tiles.capMinor, fixed: view.tiles.fixedMinor, work: view.tiles.workMinor, unc: view.tiles.uncommittedMinor },
      queue: queue.items.map((i) => `${i.chip} ${i.title}`),
    }).toEqual({
      contribution: 13230,
      paid: 18,
      refunds: 1,
      total: { views: 24000, clicks: 500, sessions: 400, starts: 50, paid: 16 },
      tiles: { cap: 9900, fixed: 3000, work: 3000, unc: 3900 },
      queue: ['HELD Price mismatch', 'REVIEW Next video test', 'DONE Two orders left unassigned'],
    });
  }, 400_000);
});
