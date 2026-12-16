/**
 * The measurement domain on a seeded Monday Map month: dashboard tiles, approach bars and the
 * exclusions box (M1, M3, M5), the funnel (M2, A7), budget and ledger (B2, B4, B5), presenter
 * comparison, the recommendation and its quiet-feed stop (M4, X1, X3, Q4), the portfolio
 * (I1, L6) and the owner console tiles (Q2).
 */
import { describe, expect, it } from 'vitest';
import { formatMoney } from '@/lib/money';
import { approveBudget } from '@/server/core';
import { budgetView, consoleTiles, dashboard, funnelTable, portfolio, presenterComparison, recommendation, roundMinor } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asRole, fixedClock } from '../helpers/factories';
import { NOW, PERIOD, QUIET_GAP, seedMondayMap, type Seeded } from './helpers';

attachTestDb({ postgres: true });

const usd = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : formatMoney(minor, 'USD'));

let seeded: Seeded | null = null;
const clock = fixedClock(NOW);
async function shop(): Promise<Seeded> {
  seeded ??= await seedMondayMap(clock);
  return seeded;
}

describe('dashboard (M1, M3, M5)', () => {
  it('reproduces the headline tiles, the approach bars and the exclusions exactly', async () => {
    const { ctx } = await shop();
    const dash = await dashboard(ctx, { period: PERIOD });
    expect(dash.currencies).toHaveLength(1);
    const usdDash = dash.currencies[0]!;
    expect(usdDash.currency).toBe('USD');
    expect(usd(usdDash.contributionMinor)).toBe('$132.30');
    expect(usdDash.paidOrders).toBe(18);
    expect(usdDash.fullRefunds).toBe(1);
    expect(usdDash.linked).toMatchObject({
      linked: 16,
      paid: 18,
      detail: '16 of 18',
    });
    expect(usdDash.linked!.share!.toFixed(3)).toBe('0.889');

    const bars = Object.fromEntries(usdDash.approaches.map((a) => [a.angle, a]));
    expect(usd(bars.product_tour!.contributionMinor)).toBe('$41.10');
    expect(bars.product_tour).toMatchObject({
      salesMinor: 7200,
      refundsMinor: 1200,
      feesMinor: 390,
      productionMinor: 1500,
      orders: 6,
    });
    expect(usd(bars.worked_example!.contributionMinor)).toBe('$98.50');
    expect(bars.worked_example).toMatchObject({
      salesMinor: 12000,
      refundsMinor: 0,
      feesMinor: 650,
      productionMinor: 1500,
      orders: 10,
    });

    const lines = Object.fromEntries(usdDash.excludes.lines.map((l) => [l.key, l.amountMinor]));
    expect(lines).toEqual({ unlinked: 2270, shared: -3000 });
    expect(usdDash.excludes.unlinkedOrders).toBe(2);
    expect(usdDash.excludes.approachesMinor + 2270 - 3000).toBe(13230);
    expect(usdDash.excludes.headlineMinor).toBe(13230);
    expect(usdDash.excludes.reconciles).toBe(true);
    expect(usdDash.contributionEvidence).toBe('observed');

    const conv = Object.fromEntries(dash.conversion.map((c) => [c.key, c.conversion]));
    expect(conv).toEqual({
      product_tour: 0.025,
      worked_example: 0.0625,
      total: 0.04,
    });
  });
});

describe('funnel table (M2, A7)', () => {
  it('per creative and the tracked total: 24,000 · 500 · 400 · 50 · 16 · 1', async () => {
    const { ctx, tour, worked, campaignId } = await shop();
    const funnel = await funnelTable(ctx, { period: PERIOD });
    const row = (id: string) => funnel.rows.find((r) => r.creativeId === id)!;
    expect(row(tour.creativeId)).toMatchObject({
      views: 18000,
      clicks: 300,
      sessions: 240,
      starts: 24,
      paid: 6,
      refunds: 1,
      excludedClicks: 5,
    });
    expect(row(worked.creativeId)).toMatchObject({
      views: 6000,
      clicks: 200,
      sessions: 160,
      starts: 26,
      paid: 10,
      refunds: 0,
      excludedClicks: 3,
    });
    expect(funnel.total).toMatchObject({
      views: 24000,
      clicks: 500,
      sessions: 400,
      visitors: 360,
      starts: 50,
      paid: 16,
      refunds: 1,
    });
    expect(funnel.clicksVsSessionsNote).toMatch(/repeat taps/);
    expect(row(tour.creativeId).labels).toMatchObject({
      views: 'observed',
      clicks: 'observed',
      sessions: 'observed',
    });

    expect((await funnelTable(ctx, { period: PERIOD, campaignId })).rows).toHaveLength(2);
    expect((await funnelTable(ctx, { period: PERIOD, campaignId: 'cmp_elsewhere' })).rows).toHaveLength(0);
    // A month with no activity has no rows and blank totals, not zeros.
    const empty = await funnelTable(ctx, { period: '2026-10' });
    expect(empty.rows).toHaveLength(0);
    expect(empty.total).toMatchObject({
      views: null,
      clicks: null,
      sessions: null,
      paid: null,
    });
  });
});

describe('budget view (B1, B2, B4, B5)', () => {
  it('$99 · $30 fixed · $30 for 12 clips · $39 uncommitted; ledger $132.30; break-even $11.35 / 6 / 7', async () => {
    const { ctx } = await shop();
    const view = await budgetView(ctx, PERIOD);
    expect(view.tiles).toMatchObject({
      capMinor: 9900,
      fixedMinor: 3000,
      workMinor: 3000,
      uncommittedMinor: 3900,
      settledClips: 12,
    });
    expect(view.reservations).toHaveLength(12);
    expect(view.reservations.every((r) => r.status === 'settled' && r.committedMinor === 250)).toBe(true);

    const usdLedger = view.ledger.currencies[0]!;
    expect(Object.fromEntries(usdLedger.lines.map((l) => [l.kind, l.amountMinor]))).toEqual({
      sale: 21600,
      refund: -1200,
      processing_fee: -1170,
      production: -3000,
      shared_tools: -3000,
    });
    expect(usd(usdLedger.afterListedCostsMinor)).toBe('$132.30');

    expect(view.breakEven).toMatchObject({
      priceMinor: 1200,
      marginPerOrderMinor: 1135,
      operatingMinor: 6000,
      ordersNeeded: 6,
      withRefundTargetMinor: 7200,
      ordersNeededWithOneRefund: 7,
    });
    expect(view.separate.find((l) => l.key === 'taxes')).toMatchObject({
      amountMinor: null,
      evidence: 'unknown',
    });
    expect(view.separate.find((l) => l.key === 'fees')).toMatchObject({
      amountMinor: 1170,
    });
    expect(view.next).toMatchObject({
      period: '2027-01',
      budget: null,
      suggestedCapMinor: 9900,
      suggestedFixedMinor: 3000,
    });

    const none = await budgetView(ctx, '2027-01');
    expect(none.budget).toBeNull();
    expect(none.tiles).toBeNull();
    expect(none.breakEven).toBeNull();
  });
});

describe('presenter comparison (H1, H3)', () => {
  it('views, clicks, orders, media cost and contribution per presenter version', async () => {
    const { ctx, tour, worked } = await shop();
    const cmp = await presenterComparison(ctx, { period: PERIOD });
    const row = (key: string) => cmp.rows.find((r) => r.key === key)!;
    expect(row(worked.presenterVersionId)).toMatchObject({
      views: 6000,
      clicks: 200,
      orders: 10,
    });
    expect(row(worked.presenterVersionId).money[0]).toMatchObject({
      currency: 'USD',
      mediaCostMinor: 1500,
      contributionMinor: 9850,
    });
    expect(row(tour.presenterVersionId).money[0]).toMatchObject({
      mediaCostMinor: 1500,
      contributionMinor: 4110,
    });
    expect(cmp.leaders[0]).toMatchObject({
      leaderKey: worked.presenterVersionId,
      gapMinor: 5740,
      narrow: false,
    });
    expect(cmp.caveats[0]).toBe('Contribution excludes fixed costs and labor.');
    expect(cmp.unevenAttribution).toBe(false);
  });
});

describe('recommendation (M4, X1, X3, K2, Q4)', () => {
  it('recommends the worked example and states the uncertainty, with the X3 readings', async () => {
    const { ctx } = await shop();
    const rec = await recommendation(ctx, { period: PERIOD });
    expect(rec.status).toBe('ready');
    expect(rec.title).toBe('Make the next video test a worked example');
    expect(rec.body).toContain('$98.50');
    expect(rec.body).toContain('$41.10');
    expect(rec.body).toContain('6.25%');
    expect(rec.uncertainty).toContain('16 linked orders (10 and 6)');
    expect(rec.uncertainty).toContain('could still be chance');
    expect(rec.nextStep).toContain('$39.00');
    expect(rec.diagnosis.earliest).toBeNull();
    expect(rec.readings).toMatchObject({
      linkedOrders: 16,
      grossMinor: 19200,
      sessions: 400,
      visitors: 360,
      starts: 50,
      startsWithoutPurchase: 34,
    });
    expect(usd(roundMinor(rec.readings!.revenuePerSessionMinor))).toBe('$0.48');
    expect(usd(roundMinor(rec.readings!.revenuePerVisitorMinor))).toBe('$0.53');
    expect(rec.readings!.abandonment).toBe(0.68);
    expect(rec.questions.map((q) => q.question)).toEqual(['Can the app observe the sale?', 'Did paid orders cover listed costs?', 'Is there enough evidence to expand?']);
    expect(rec.questions[1]!.answer).toContain('$132.30');
  });

  it('a quiet order feed disables sales-based recommendations (release 04 exit test)', async () => {
    const { ctx } = await shop();
    clock.advance(QUIET_GAP);
    try {
      const rec = await recommendation(ctx, { period: PERIOD });
      expect(rec.status).toBe('disabled');
      expect(rec.feed.status).toBe('quiet');
      expect(rec.disabledReason).toMatch(/went quiet/);
      expect(rec.readings).toBeNull();
      expect(rec.verdict).toBeNull();
      expect(rec.diagnosis.steps.filter((s) => s.state === 'not_observed').map((s) => s.key)).toEqual(['starts_paid', 'sales_margin']);
      // The figures themselves stay visible; only the recommendation stops.
      const dash = await dashboard(ctx, { period: PERIOD });
      expect(dash.feed.salesRecommendationsAllowed).toBe(false);
      expect(dash.currencies[0]!.contributionMinor).toBe(13230);
    } finally {
      clock.set(NOW);
    }
  });
});

describe('portfolio (I1, L5, L6)', () => {
  it('per product and campaign, common costs allocated once with the rule shown', async () => {
    const { ctx, productId, campaignId } = await shop();
    const view = await portfolio(ctx, { period: PERIOD });
    const product = view.products.find((p) => p.id === productId)!;
    const campaign = product.campaigns.find((c) => c.id === campaignId)!;
    expect(campaign).toMatchObject({
      outcome: 'sales',
      outcomeValue: 16,
      outcomeEvidence: 'observed',
    });
    expect(campaign.money[0]).toMatchObject({
      currency: 'USD',
      netMinor: 13960,
    });
    expect(product.unassigned[0]).toMatchObject({ netMinor: 2270 });
    expect(product.total[0]).toMatchObject({ netMinor: 16230 });
    expect(view.common).toEqual([
      {
        currency: 'USD',
        amountMinor: -3000,
        items: [expect.stringContaining('Shared operating tools')],
        evidence: 'observed',
      },
    ]);
    expect(product.commonShare).toEqual([{ currency: 'USD', amountMinor: -3000, evidence: 'modeled' }]);
    expect(view.totals).toEqual([
      {
        currency: 'USD',
        afterListedCostsMinor: 13230,
        reconciles: true,
        evidence: 'observed',
      },
    ]);
    expect(view.allocationRule).toMatch(/counted once/);
  });
});

describe('owner console tiles (Q2)', () => {
  it('16 of 18 linked, $39 unused, offers on hold', async () => {
    const { ctx } = await shop();
    const tiles = await consoleTiles(ctx);
    expect(tiles).toMatchObject({
      period: PERIOD,
      linkedOrders: 16,
      paidOrders: 18,
      offersOnHold: 0,
    });
    // November had no budget: nothing is passed off as last period's unused budget.
    expect(tiles.unusedBudgetLastPeriod).toBeNull();
    expect(tiles.unusedBudgetThisPeriod).toEqual({
      period: PERIOD,
      amountMinor: 3900,
      currency: 'USD',
      toDate: true,
    });
    expect(tiles.budgetTile).toEqual({
      period: PERIOD,
      amountMinor: 3900,
      currency: 'USD',
      toDate: true,
      label: 'Uncommitted this month so far',
    });
  });

  it("last period's unused budget comes from the previous, closed month", async () => {
    const { ctx } = await seedMondayMap(fixedClock(NOW), {
      name: 'Closed November shop',
    });
    await approveBudget(ctx, {
      period: '2026-11',
      capMinor: 5000,
      fixedMinor: 3000,
    });
    const tiles = await consoleTiles(ctx);
    expect(tiles.unusedBudgetLastPeriod).toEqual({
      period: '2026-11',
      amountMinor: 2000,
      currency: 'USD',
      toDate: false,
    });
    expect(tiles.unusedBudgetThisPeriod).toMatchObject({
      period: PERIOD,
      amountMinor: 3900,
      toDate: true,
    });
    expect(tiles.budgetTile).toMatchObject({
      period: '2026-11',
      label: 'Unused budget last period',
    });
  });

  it('a viewer can read every report', async () => {
    const { ctx } = await shop();
    const viewer = asRole(ctx, 'viewer');
    await expect(dashboard(viewer, { period: PERIOD })).resolves.toBeTruthy();
    await expect(budgetView(viewer, PERIOD)).resolves.toBeTruthy();
    await expect(consoleTiles(viewer)).resolves.toBeTruthy();
  });

  it('rejects a malformed period', async () => {
    const { ctx } = await shop();
    await expect(dashboard(ctx, { period: '2026-13' })).rejects.toMatchObject({
      code: 'invalid',
    });
  });
});
