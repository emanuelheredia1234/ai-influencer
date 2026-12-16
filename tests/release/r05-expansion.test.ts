/**
 * Release 05 exit test: each account has independent rights, costs and events; unlinked sales
 * remain visible (REQUIREMENTS I1, L1, L4–L6, O9, R2).
 */
import { describe, expect, it } from 'vitest';
import { approveBudget, getBudgetSummary, reserveCost } from '@/server/core';
import { importSellerFeed, salesSummary, sellerFeedSummary } from '@/server/commerce';
import { listCampaigns } from '@/server/creative';
import { createProduct, grantRights, hasActiveGrant, listRights } from '@/server/evidence';
import { consoleTiles, dashboard, portfolio } from '@/server/measurement';
import { listUnlinkedOrders } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { NOW, PERIOD, seedMondayMap } from '../measurement/helpers';

attachTestDb({ postgres: true });

describe('release 05: expansion', () => {
  it('two accounts: rights, costs and events never cross, and each keeps its unlinked sales visible', async () => {
    const clock = fixedClock(NOW);
    const shop = await seedMondayMap(clock, { name: 'Monday Map seller' });
    const { ctx: other } = await createTestWorkspace({ name: 'PaintPro seller', now: clock.now });

    // Rights: a grant in one account means nothing in the other.
    await grantRights(shop.ctx, { kind: 'music', productId: shop.productId, subjectType: 'asset', subjectId: 'ast_backgroundtrack1', grantor: 'Library', source: 'License #42', allowedUse: 'Background music in promotion' });
    const music = { kind: 'music' as const, productId: shop.productId, subjectType: 'asset', subjectId: 'ast_backgroundtrack1' };
    expect(await hasActiveGrant(shop.ctx, music)).toBe(true);
    expect(await hasActiveGrant(other, music)).toBe(false);
    expect(await listRights(other, { productId: shop.productId })).toEqual([]);

    // Costs: each account has its own budget; spending in one does not move the other.
    await approveBudget(other, { period: PERIOD, capMinor: 5000, fixedMinor: 1000 });
    const before = (await getBudgetSummary(shop.ctx, PERIOD))!;
    const reserved = await reserveCost(other, { taskKey: 'render:paintpro:1', purpose: 'Screen demo clip', estimateMaxMinor: 250, quote: { unitMinor: 250 } });
    expect(reserved.ok).toBe(true);
    expect(await getBudgetSummary(shop.ctx, PERIOD)).toEqual(before);
    expect((await getBudgetSummary(other, PERIOD))!.availableMinor).toBe(5000 - 1000 - 250);

    // Events: the other account's seller feed adds nothing to the Monday Map figures.
    const paintpro = await createProduct(other, { name: 'PaintPro Estimator', kind: 'software' });
    const feed = await importSellerFeed(other, {
      productId: paintpro.id,
      source: 'upload',
      records: [
        { referenceId: 'pp-1001', status: 'approved', amountMinor: 1900, currency: 'USD', occurredAt: clock.now(), kind: 'order' },
        { referenceId: 'pp-1002', status: 'approved', amountMinor: 1900, currency: 'USD', occurredAt: clock.now(), kind: 'order' },
      ],
    });
    expect(feed).toBeTruthy();
    expect((await dashboard(shop.ctx, { period: PERIOD })).currencies[0]!.contributionMinor).toBe(13230);
    expect((await consoleTiles(shop.ctx)).paidOrders).toBe(18);
    expect(await listCampaigns(other)).toEqual([]);
    expect((await portfolio(other, { period: PERIOD })).products.map((p) => p.name)).not.toContain('Monday Map');

    // Unlinked sales stay visible: in the Monday Map ledger (2 orders, $22.70) and as seller-feed
    // records without a link in the other account.
    const dash = (await dashboard(shop.ctx, { period: PERIOD })).currencies[0]!;
    expect(dash.excludes.unlinkedOrders).toBe(2);
    expect(dash.excludes.lines.find((l) => l.key === 'unlinked')?.amountMinor).toBe(2270);
    expect(await salesSummary(shop.ctx, { period: PERIOD })).toMatchObject({ paidOrders: 18, linkedOrders: 16 });
    expect((await listUnlinkedOrders(shop.ctx)).length).toBeGreaterThanOrEqual(2);
    const otherFeed = await sellerFeedSummary(other);
    expect(JSON.stringify(otherFeed)).toMatch(/unassigned/);
    const view = await portfolio(shop.ctx, { period: PERIOD });
    expect(view.products.find((p) => p.id === shop.productId)!.unassigned[0]).toMatchObject({ netMinor: 2270 });
  });
});
