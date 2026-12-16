/**
 * Reviewer tests: each one demonstrates a defect and passes once it is fixed.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { creatives, links, orders } from '@/db/schema';
import { budgetView, dashboard, funnelTable, presenterComparison, recommendation } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { createTestCreative, createTestLink } from '../helpers/records';
import { NOW, PERIOD, seedMondayMap, seedOrder } from './helpers';

attachTestDb({ postgres: true });

describe('review: test-mode payments are not money (countsAsRevenue)', () => {
  it('a test-mode order in a real workspace does not change the headline, the bars or the presenter money', async () => {
    const clock = fixedClock(NOW);
    const shop = await seedMondayMap(clock, { name: 'Test payment shop' });
    const testOrderId = await seedOrder(shop.ctx, {
      productId: shop.productId,
      offerId: shop.offerId,
      spec: {
        credit: {
          kind: 'creative',
          creativeId: shop.worked.creativeId,
          linkId: shop.worked.linkId,
          campaignId: shop.campaignId,
        },
        paidAt: new Date('2026-12-19T10:00:00Z'),
      },
    });
    await shop.ctx.db((tx) => tx.update(orders).set({ isTest: true }).where(eq(orders.id, testOrderId)));

    const dash = await dashboard(shop.ctx, { period: PERIOD });
    const usd = dash.currencies[0]!;
    // salesSummary already leaves the test order out:
    expect(usd.paidOrders).toBe(18);
    // ...but the money comes from raw postings, which include it.
    const ledger = (await budgetView(shop.ctx, PERIOD)).ledger.currencies.find((c) => c.currency === 'USD')!;
    expect(ledger.afterListedCostsMinor).toBe(13230);
    expect(usd.contributionMinor).toBe(ledger.afterListedCostsMinor);
    const worked = usd.approaches.find((a) => a.angle === 'worked_example')!;
    expect(worked.contributionMinor).toBe(9850);
    expect(worked.orders).toBe(10);

    const presenters = await presenterComparison(shop.ctx, { period: PERIOD });
    const workedRow = presenters.rows.find((r) => r.key === shop.worked.presenterVersionId)!;
    expect(workedRow.money[0]!.contributionMinor).toBe(9850);
  });
});

describe('review: conversion per tracked session uses only rows with tracked sessions', () => {
  it("orders credited to an external-only video are not divided by other videos' sessions", async () => {
    const clock = fixedClock(NOW);
    const shop = await seedMondayMap(clock, { name: 'External row shop' });
    // A third video whose only link goes to an external seller page (sessions unknown).
    const creativeId = await createTestCreative(shop.ctx, shop.campaignId, 'published');
    await shop.ctx.db((tx) => tx.update(creatives).set({ angle: 'worked_example' }).where(eq(creatives.id, creativeId)));
    const linkId = await createTestLink(shop.ctx);
    await shop.ctx.db((tx) => tx.update(links).set({ creativeId, campaignId: shop.campaignId }).where(eq(links.id, linkId)));
    for (let i = 0; i < 4; i++) {
      await seedOrder(shop.ctx, {
        productId: shop.productId,
        offerId: shop.offerId,
        spec: {
          credit: {
            kind: 'creative',
            creativeId,
            linkId,
            campaignId: shop.campaignId,
          },
          paidAt: new Date(`2026-12-1${i}T10:00:00Z`),
        },
      });
    }

    const funnel = await funnelTable(shop.ctx, { period: PERIOD });
    const external = funnel.rows.find((r) => r.creativeId === creativeId)!;
    expect(external.sessions).toBeNull();
    expect(external.paid).toBe(4);
    // Tracked total conversion: 16 paid over 400 tracked sessions = 4%, not 20 / 400 = 5%.
    expect(funnel.total.conversion).toBeCloseTo(16 / 400, 6);

    const dash = await dashboard(shop.ctx, { period: PERIOD });
    const workedConv = dash.conversion.find((c) => c.key === 'worked_example')!;
    // Worked example: 10 paid over 160 tracked sessions = 6.25%, not 14 / 160 = 8.75%.
    expect(workedConv.conversion).toBeCloseTo(10 / 160, 6);

    // X3 abandonment on the same cohort: 50 starts, 34 without a purchase = 68%.
    const rec = await recommendation(shop.ctx, { period: PERIOD });
    expect(rec.readings?.revenuePerSessionMinor).toBeCloseTo(48, 6);
    expect(rec.readings?.abandonment).toBeCloseTo(0.68, 6);
  });
});
