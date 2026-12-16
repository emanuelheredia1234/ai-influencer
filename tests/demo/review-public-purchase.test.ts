/**
 * Review: the sample figures must stay exact for every viewer. A public visitor completing a
 * mock purchase on a sample landing page (anyone on the internet can) must not change them,
 * and the sample must still show its figures when a viewer opens it after December 2026.
 */
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { landingPages } from '@/db/schema';
import { publicCtx, systemCtx, type Ctx } from '@/server/core';
import { payMockCheckout, startCheckout } from '@/server/commerce';
import { COMPARISON_PERIOD, PILOT_PERIOD, ensureDemoWorkspace } from '@/server/demo';
import { consoleTiles, dashboard, presenterComparison } from '@/server/measurement';
import { asRole } from '../helpers/factories';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb();

const WALL = new Date('2026-12-16T12:00:00.000Z');
let ids: string[] = [];

beforeAll(async () => {
  ids = (await ensureDemoWorkspace()).workspaceIds;
}, 240_000);

async function viewer(id: string, now: Date): Promise<Ctx> {
  return asRole(await systemCtx(id, { now: () => now }), 'viewer');
}

describe('sample figures are fixed', () => {
  it('a public mock purchase on the comparison sample page leaves H1 unchanged', async () => {
    const [page] = await withSystem((tx) => tx.select().from(landingPages).where(eq(landingPages.slug, 'monday-map-comparison-sample')));
    expect(page?.currentVersionId).toBeTruthy();
    const before = await presenterComparison(await viewer(ids[1]!, WALL), { period: COMPARISON_PERIOD });
    const beforeDash = (await dashboard(await viewer(ids[1]!, WALL), { period: COMPARISON_PERIOD })).currencies[0]!;

    const ctx = await publicCtx(ids[1]!, { now: () => WALL });
    const started = await startCheckout(ctx, { landingPageVersionId: page!.currentVersionId!, sessionRef: null }, { baseUrl: 'https://example.test' });
    await payMockCheckout(started.orderId, {}, { now: () => WALL });

    const afterDash = (await dashboard(await viewer(ids[1]!, WALL), { period: COMPARISON_PERIOD })).currencies[0]!;
    const after = await presenterComparison(await viewer(ids[1]!, WALL), { period: COMPARISON_PERIOD });
    expect(after.unevenAttribution).toBe(before.unevenAttribution);
    expect(afterDash.paidOrders).toBe(beforeDash.paidOrders);
    expect(afterDash.contributionMinor).toBe(beforeDash.contributionMinor);
  });

  it('Q2 tiles still show 16 / 18 when a viewer opens the sample in January 2027', async () => {
    const tiles = await consoleTiles(await viewer(ids[0]!, new Date('2027-01-05T12:00:00.000Z')));
    expect(tiles).toMatchObject({ linkedOrders: 16, paidOrders: 18, offersOnHold: 1 });
  });

  it('the revenue dashboard with no period chosen shows $132.30 in January 2027', async () => {
    const dash = await dashboard(await viewer(ids[0]!, new Date('2027-01-05T12:00:00.000Z')), {});
    expect(dash.currencies[0]?.contributionMinor ?? null).toBe(13230);
    void PILOT_PERIOD;
  });
});
