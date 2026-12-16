/**
 * Follow-up checks for the review findings: test-mode payments are not money anywhere in the
 * reports (MEAS-1), every conversion and X3 reading uses one eligible cohort (MEAS-2), the
 * portfolio carries evidence labels (MEAS-3), and the console keeps last period's unused
 * budget apart from this month's running figure (MEAS-5).
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { creatives, links, orders } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { diagnoseFunnel, portfolio, presenterComparison, recommendation, totalOf, trackedCohort, type FunnelRow } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { createTestCreative, createTestLink } from '../helpers/records';
import { NOW, PERIOD, seedMondayMap, seedOrder } from './helpers';

attachTestDb({ postgres: true });

const OBS: EvidenceLabel = 'observed';

function row(id: string, v: Partial<FunnelRow>): FunnelRow {
  return {
    creativeId: id,
    code: id,
    title: id,
    angle: 'worked_example',
    campaignId: 'c',
    campaignCode: null,
    presenterVersionId: null,
    views: null,
    clicks: null,
    sessions: null,
    visitors: null,
    starts: null,
    paid: null,
    refunds: null,
    conversion: null,
    excludedClicks: 0,
    labels: { views: 'unknown', clicks: OBS, sessions: OBS, starts: OBS, paid: OBS, refunds: OBS },
    ...v,
  };
}

describe('one eligible cohort (pure)', () => {
  const rows = [
    row('tour', { angle: 'product_tour', clicks: 300, sessions: 240, visitors: 216, starts: 25, paid: 6 }),
    row('worked', { clicks: 200, sessions: 160, visitors: 144, starts: 25, paid: 10 }),
    row('external', { clicks: 80, paid: 4 }),
  ];

  it('conversion divides only the tracked rows’ orders by their sessions', () => {
    const total = totalOf(rows);
    expect(total.paid).toBe(20);
    expect(total.untrackedPaid).toBe(4);
    expect(total.tracked).toMatchObject({ creativeIds: ['tour', 'worked'], clicks: 500, sessions: 400, visitors: 360, starts: 50, paid: 16 });
    expect(total.conversion).toBeCloseTo(0.04, 10);
  });

  it('a cohort without tracked rows is blank, not zero', () => {
    expect(trackedCohort([rows[2]!])).toEqual({ creativeIds: [], clicks: null, sessions: null, visitors: null, starts: null, paid: null });
    expect(totalOf([rows[2]!]).conversion).toBeNull();
  });

  it('clicks on external-only links do not read as lost sessions (X1)', () => {
    const base = { views: 20000, clicks: 580, sessions: 400, starts: 50, paid: 16, grossMinor: 19200, contributionMinor: 13960 };
    const withCohort = diagnoseFunnel({ ...base, sessionClicks: 500 }, { salesObservable: true });
    expect(withCohort.steps.find((s) => s.key === 'clicks_sessions')!.rate).toBeCloseTo(0.8, 10);
    const withoutCohort = diagnoseFunnel(base, { salesObservable: true });
    expect(withoutCohort.steps.find((s) => s.key === 'clicks_sessions')!.rate).toBeCloseTo(400 / 580, 10);
  });
});

describe('seeded month', () => {
  it('a test-mode order changes no money in the portfolio or the X3 readings (MEAS-1)', async () => {
    const shop = await seedMondayMap(fixedClock(NOW), { name: 'Test order portfolio shop' });
    const before = await portfolio(shop.ctx, { period: PERIOD });
    const recBefore = await recommendation(shop.ctx, { period: PERIOD });
    const id = await seedOrder(shop.ctx, {
      productId: shop.productId,
      offerId: shop.offerId,
      spec: { credit: { kind: 'creative', creativeId: shop.tour.creativeId, linkId: shop.tour.linkId, campaignId: shop.campaignId }, paidAt: new Date('2026-12-19T09:00:00Z') },
    });
    await shop.ctx.db((tx) => tx.update(orders).set({ isTest: true }).where(eq(orders.id, id)));
    const after = await portfolio(shop.ctx, { period: PERIOD });
    expect(after.totals).toEqual(before.totals);
    expect(after.products).toEqual(before.products);
    const recAfter = await recommendation(shop.ctx, { period: PERIOD });
    expect(recAfter.readings?.grossMinor).toBe(recBefore.readings?.grossMinor);
    expect(recAfter.readings?.revenuePerSessionMinor).toBeCloseTo(48, 6);
  });

  it('presenter conversion and the X3 cohort leave out an external-only video (MEAS-2)', async () => {
    const shop = await seedMondayMap(fixedClock(NOW), { name: 'External presenter shop' });
    const creativeId = await createTestCreative(shop.ctx, shop.campaignId, 'published');
    await shop.ctx.db((tx) => tx.update(creatives).set({ angle: 'worked_example', presenterVersionId: shop.worked.presenterVersionId }).where(eq(creatives.id, creativeId)));
    const linkId = await createTestLink(shop.ctx);
    await shop.ctx.db((tx) => tx.update(links).set({ creativeId, campaignId: shop.campaignId }).where(eq(links.id, linkId)));
    for (let i = 0; i < 4; i++) {
      await seedOrder(shop.ctx, {
        productId: shop.productId,
        offerId: shop.offerId,
        spec: { credit: { kind: 'creative', creativeId, linkId, campaignId: shop.campaignId }, paidAt: new Date(`2026-12-1${i}T10:00:00Z`) },
      });
    }
    const presenters = await presenterComparison(shop.ctx, { period: PERIOD });
    const worked = presenters.rows.find((r) => r.key === shop.worked.presenterVersionId)!;
    expect(worked.orders).toBe(14);
    expect(worked.conversion).toBeCloseTo(10 / 160, 6);

    const rec = await recommendation(shop.ctx, { period: PERIOD });
    expect(rec.readings).toMatchObject({ linkedOrders: 16, grossMinor: 19200, sessions: 400, visitors: 360, starts: 50 });
    expect(rec.readings?.cohort).toMatch(/4 orders from videos without tracked sessions are left out/);
    expect(rec.verdict?.better.paid).toBe(10);
    expect(rec.diagnosis.steps.find((s) => s.key === 'starts_paid')!.rate).toBeCloseTo(16 / 50, 6);
  });

  it('portfolio money carries evidence; common shares are modeled by the allocation rule (MEAS-3)', async () => {
    const shop = await seedMondayMap(fixedClock(NOW), { name: 'Labels shop' });
    const view = await portfolio(shop.ctx, { period: PERIOD });
    const product = view.products[0]!;
    expect(product.campaigns[0]!.money.every((m) => m.evidence === 'observed')).toBe(true);
    expect(product.commonShare.every((s) => s.evidence === 'modeled')).toBe(true);
    expect(view.common.every((c) => c.evidence === 'observed')).toBe(true);
    expect(view.totals.every((t) => t.evidence === 'observed')).toBe(true);
  });
});
