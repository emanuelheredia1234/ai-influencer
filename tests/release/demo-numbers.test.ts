/**
 * Release test: the seeded demo reproduces every sample figure of the blueprint exactly, read
 * through the measurement (and owner console) exports (REQUIREMENTS M5, B2, B4, B5, H1, Q2, Q3,
 * L2, X3). Runs on real Postgres too when TEST_DATABASE_URL is set.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { COMPARISON_FIGURES, PILOT_FIGURES, QUEUE_ITEMS } from '@/app/(marketing)/_parts/figures';
import { formatMoney } from '@/lib/money';
import { asRole } from '../helpers/factories';
import { systemCtx, type Ctx } from '@/server/core';
import { listAssignments, listCampaigns } from '@/server/creative';
import { COMPARISON_PERIOD, DEMO_NOW, PILOT_PERIOD, ensureDemoWorkspace } from '@/server/demo';
import { listProducts } from '@/server/evidence';
import {
  budgetView,
  consoleTiles,
  dashboard,
  funnelTable,
  portfolio,
  presenterComparison,
  recommendation,
  roundMinor,
} from '@/server/measurement';
import { ownerQueue } from '@/server/operations';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb({ postgres: true });

const usd = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : formatMoney(minor, 'USD'));

let pilot: Ctx;
let comparison: Ctx;

beforeAll(async () => {
  const seeded = await ensureDemoWorkspace();
  expect(seeded.created).toBe(true);
  // A viewer reads the sample on the demo's own clock, as every shared visitor does.
  pilot = asRole(await systemCtx(seeded.workspaceIds[0]!, { now: () => DEMO_NOW }), 'viewer');
  comparison = asRole(await systemCtx(seeded.workspaceIds[1]!, { now: () => DEMO_NOW }), 'viewer');
}, 240_000);

describe('Monday Map dashboard (M1, M3, M5)', () => {
  it('$132.30 · 18 paid · 1 full refund · 88.9% (16 of 18)', async () => {
    const dash = await dashboard(pilot, { period: PILOT_PERIOD });
    expect(dash.currencies).toHaveLength(1);
    const c = dash.currencies[0]!;
    expect(c.currency).toBe('USD');
    expect(usd(c.contributionMinor)).toBe('$132.30');
    expect(c.paidOrders).toBe(18);
    expect(c.fullRefunds).toBe(1);
    expect(c.linked).toMatchObject({ linked: 16, paid: 18, detail: '16 of 18' });
    expect((c.linked!.share! * 100).toFixed(1)).toBe('88.9');
    expect(c.contributionEvidence).toBe('observed');
  });

  it('per approach: tour → $41.10, worked example → $98.50; unlinked $22.70; shared $30 once', async () => {
    const c = (await dashboard(pilot, { period: PILOT_PERIOD })).currencies[0]!;
    const bars = Object.fromEntries(c.approaches.map((a) => [a.angle, a]));
    expect(bars.product_tour).toMatchObject({ salesMinor: 7200, refundsMinor: 1200, feesMinor: 390, productionMinor: 1500, contributionMinor: 4110, orders: 6 });
    expect(bars.worked_example).toMatchObject({ salesMinor: 12000, refundsMinor: 0, feesMinor: 650, productionMinor: 1500, contributionMinor: 9850, orders: 10 });
    expect(usd(bars.product_tour!.contributionMinor)).toBe('$41.10');
    expect(usd(bars.worked_example!.contributionMinor)).toBe('$98.50');
    const lines = Object.fromEntries(c.excludes.lines.map((l) => [l.key, l.amountMinor]));
    expect(lines).toEqual({ unlinked: 2270, shared: -3000 });
    expect(usd(lines.unlinked)).toBe('$22.70');
    expect(c.excludes.unlinkedOrders).toBe(2);
    // 41.10 + 98.50 + 22.70 − 30 = 132.30
    expect(c.excludes).toMatchObject({ approachesMinor: 13960, headlineMinor: 13230, reconciles: true });
  });

  it('conversion per tracked session: 2.5% / 6.25% / 4%', async () => {
    const dash = await dashboard(pilot, { period: PILOT_PERIOD });
    expect(Object.fromEntries(dash.conversion.map((r) => [r.key, r.conversion]))).toEqual({ product_tour: 0.025, worked_example: 0.0625, total: 0.04 });
  });
});

describe('funnel (M2, A7)', () => {
  it('tour 18,000 / 300 / 240 / 24 / 6 / 1; worked 6,000 / 200 / 160 / 26 / 10 / 0; total 24,000 / 500 / 400 / 50 / 16 / 1', async () => {
    const funnel = await funnelTable(pilot, { period: PILOT_PERIOD });
    expect(funnel.rows).toHaveLength(2);
    const byAngle = Object.fromEntries(funnel.rows.map((r) => [r.angle, r]));
    expect(byAngle.product_tour).toMatchObject({ code: 'A01', views: 18000, clicks: 300, sessions: 240, visitors: 216, starts: 24, paid: 6, refunds: 1 });
    expect(byAngle.worked_example).toMatchObject({ code: 'B01', views: 6000, clicks: 200, sessions: 160, visitors: 144, starts: 26, paid: 10, refunds: 0 });
    expect(funnel.total).toMatchObject({ views: 24000, clicks: 500, sessions: 400, visitors: 360, starts: 50, paid: 16, refunds: 1 });
    // Link previews and bots reached the redirect but are not clicks.
    expect(byAngle.product_tour!.excludedClicks).toBe(5);
    expect(byAngle.worked_example!.excludedClicks).toBe(3);
    expect(funnel.clicksVsSessionsNote).toMatch(/repeat taps/);
    for (const row of funnel.rows) expect(row.labels).toMatchObject({ views: 'observed', clicks: 'observed', sessions: 'observed', paid: 'observed' });
  });

  it('X3 readings: $0.48 per session, $0.53 per visitor, 68% abandonment', async () => {
    const rec = await recommendation(pilot, { period: PILOT_PERIOD });
    expect(rec.status).toBe('ready');
    expect(rec.readings).toMatchObject({ linkedOrders: 16, grossMinor: 19200, sessions: 400, visitors: 360, starts: 50, startsWithoutPurchase: 34, abandonment: 0.68 });
    expect(usd(roundMinor(rec.readings!.revenuePerSessionMinor))).toBe('$0.48');
    expect(usd(roundMinor(rec.readings!.revenuePerVisitorMinor))).toBe('$0.53');
    expect(rec.body).toContain('$98.50');
  });
});

describe('budget and ledger (B2, B4, B5)', () => {
  it('tiles $99 / $30 / $30 / $39; ledger $216.00 − $12.00 − $11.70 − $30.00 − $30.00 = $132.30', async () => {
    const view = await budgetView(pilot, PILOT_PERIOD);
    expect(view.tiles).toMatchObject({ capMinor: 9900, fixedMinor: 3000, workMinor: 3000, uncommittedMinor: 3900, settledClips: 12 });
    expect([view.tiles!.capMinor, view.tiles!.fixedMinor, view.tiles!.workMinor, view.tiles!.uncommittedMinor].map(usd)).toEqual(['$99.00', '$30.00', '$30.00', '$39.00']);
    expect(view.reservations).toHaveLength(12);
    expect(view.reservations.every((r) => r.status === 'settled' && r.committedMinor === 250)).toBe(true);

    const ledger = view.ledger.currencies[0]!;
    expect(Object.fromEntries(ledger.lines.map((l) => [l.kind, l.amountMinor]))).toEqual({
      sale: 21600,
      refund: -1200,
      processing_fee: -1170,
      production: -3000,
      shared_tools: -3000,
    });
    expect(usd(ledger.afterListedCostsMinor)).toBe('$132.30');
    expect(view.breakEven).toMatchObject({ priceMinor: 1200, marginPerOrderMinor: 1135, operatingMinor: 6000, ordersNeeded: 6, withRefundTargetMinor: 7200, ordersNeededWithOneRefund: 7 });
  });
});

describe('owner console (Q2, Q3)', () => {
  it('tiles: 16 / 18 linked, $39 unused, 1 offer on hold', async () => {
    const tiles = await consoleTiles(pilot);
    expect(tiles).toMatchObject({ period: PILOT_PERIOD, linkedOrders: 16, paidOrders: 18, offersOnHold: 1 });
    expect(tiles.budgetTile).toMatchObject({ amountMinor: 3900, currency: 'USD' });
  });

  it('queue: HELD price mismatch, REVIEW next video test, DONE two orders unassigned — one action each', async () => {
    const queue = await ownerQueue(pilot, { schedule: false });
    expect(queue.items.map((i) => [i.chip, i.title, i.body, i.action.label])).toEqual([
      ['HELD', 'Price mismatch', 'The approved Monday Map offer is $12. The new checkout preview says $15. Two drafts mention the old price.', 'Review evidence'],
      ['REVIEW', 'Next video test', 'Worked examples earned $98.50 after direct costs. Review one new storyboard before paying for a render.', 'Open storyboard'],
      ['DONE', 'Two orders left unassigned', 'The ledger includes both paid orders. The system found no supported source link for either purchase.', 'Check attribution'],
    ]);
    expect(queue.tiles).toMatchObject({ linkedOrders: 16, paidOrders: 18, offersOnHold: 1 });
  });
});

describe('presenter comparison (H1), its own sample workspace', () => {
  it('Expert $200.90, Relatable Friend $213.35, Motivator $106.20; the $12.45 gap is narrow', async () => {
    const cmp = await presenterComparison(comparison, { period: COMPARISON_PERIOD });
    const rows = Object.fromEntries(cmp.rows.map((r) => [r.name, r]));
    expect(Object.keys(rows).sort()).toEqual(['Expert', 'Motivator', 'Relatable Friend']);
    const figures = (name: string) => {
      const r = rows[name]!;
      return [r.views, r.clicks, r.orders, r.money[0]!.mediaCostMinor, r.money[0]!.contributionMinor];
    };
    expect(figures('Expert')).toEqual([42000, 840, 34, 18500, 20090]);
    expect(figures('Relatable Friend')).toEqual([68000, 1020, 21, 2500, 21335]);
    expect(figures('Motivator')).toEqual([120000, 720, 12, 3000, 10620]);
    for (const r of cmp.rows) expect(r.money[0]).toMatchObject({ currency: 'USD', refundsMinor: 0, feesMinor: r.orders! * 65, salesMinor: r.orders! * 1200 });
    expect(cmp.leaders[0]).toMatchObject({ leaderName: 'Relatable Friend', runnerUpName: 'Expert', gapMinor: 1245, narrow: true });
    expect(usd(cmp.leaders[0]!.gapMinor)).toBe('$12.45');
    expect(cmp.caveats[0]).toBe('Contribution excludes fixed costs and labor.');
    expect(cmp.unevenAttribution).toBe(false);
  });
});

describe('example library (L2)', () => {
  it('Monday Map, CoreFit30, PaintPro Estimator and VentureForge, each with its measurement limit', async () => {
    const products = await listProducts(pilot);
    const names = products.map((p) => p.product.name).sort();
    expect(names).toEqual(['CoreFit30', 'Monday Map', 'PaintPro Estimator', 'VentureForge']);
    expect(products.every((p) => p.product.isDemo)).toBe(true);

    const campaigns = await listCampaigns(pilot);
    const outcome = (productName: string) => campaigns.filter((c) => c.productName === productName).map((c) => c.primaryOutcome);
    expect(outcome('Monday Map')).toEqual(['sales']);
    expect(outcome('CoreFit30')).toEqual(['traffic']);
    expect(outcome('PaintPro Estimator')).toEqual(['subscriptions']);
    expect(outcome('VentureForge')).toEqual([]);
    expect(campaigns.find((c) => c.productName === 'CoreFit30')!.name).toMatch(/clicks only until a purchase feed is connected/);

    // Eli: approved for PaintPro; for VentureForge only proposed until the owner approves this offer.
    const byProduct = Object.fromEntries(products.map((p) => [p.product.name, p.product.id]));
    expect((await listAssignments(pilot, { productId: byProduct['PaintPro Estimator'] })).map((a) => a.status)).toEqual(['approved']);
    expect((await listAssignments(pilot, { productId: byProduct.VentureForge })).map((a) => a.status)).toEqual(['proposed']);

    // The library adds no money to the month: the portfolio still reconciles to $132.30.
    const view = await portfolio(pilot, { period: PILOT_PERIOD });
    expect(view.totals).toEqual([expect.objectContaining({ currency: 'USD', afterListedCostsMinor: 13230, reconciles: true })]);
  });
});

describe('landing page figures (src/app/(marketing)/_parts/figures.ts)', () => {
  // The public landing page prints these literals; they must be what the seeded demo shows.
  const whole = (minor: number) => usd(minor).replace(/\.00$/, '');
  const count = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');
  const percent = (share: number) => `${Number((share * 100).toFixed(2))}%`;

  it('Monday Map pilot: dashboard, ledger, funnel, budget and queue', async () => {
    const p = PILOT_FIGURES;
    const dash = await dashboard(pilot, { period: PILOT_PERIOD });
    const c = dash.currencies[0]!;
    expect(usd(c.contributionMinor)).toBe(p.afterListedCosts);
    expect(String(c.paidOrders)).toBe(p.paidOrders);
    expect(String(c.fullRefunds)).toBe(p.fullRefunds);
    expect(`${(c.linked!.share! * 100).toFixed(1)}%`).toBe(p.linkedShare);
    expect(c.linked!.detail).toBe(p.linkedOf);
    const bars = Object.fromEntries(c.approaches.map((a) => [a.angle, a]));
    expect(usd(bars.product_tour!.contributionMinor)).toBe(p.tour.earned);
    expect(usd(bars.worked_example!.contributionMinor)).toBe(p.worked.earned);
    expect(String(bars.worked_example!.orders)).toBe(p.worked.paid);
    const excluded = Object.fromEntries(c.excludes.lines.map((l) => [l.key, l.amountMinor]));
    expect(usd(excluded.unlinked)).toBe(p.unlinkedAmount);
    expect(String(c.excludes.unlinkedOrders)).toBe(p.unlinkedOrders);
    const conversion = Object.fromEntries(dash.conversion.map((r) => [r.key, r.conversion]));
    expect(percent(conversion.product_tour!)).toBe(p.tour.conversion);
    expect(percent(conversion.worked_example!)).toBe(p.worked.conversion);

    const funnel = await funnelTable(pilot, { period: PILOT_PERIOD });
    for (const [angle, figures] of [
      ['product_tour', p.tour],
      ['worked_example', p.worked],
    ] as const) {
      const row = funnel.rows.find((r) => r.angle === angle)!;
      expect([row.code, row.views, row.clicks, row.sessions, row.starts, row.paid, row.refunds].map((v) => (typeof v === 'number' ? count(v) : v))).toEqual([
        figures.code,
        figures.views,
        figures.clicks,
        figures.sessions,
        figures.starts,
        figures.paid,
        figures.refunds,
      ]);
    }

    const view = await budgetView(pilot, PILOT_PERIOD);
    const ledger = Object.fromEntries(view.ledger.currencies[0]!.lines.map((l) => [l.kind, usd(l.amountMinor)]));
    expect(ledger).toEqual({
      sale: p.ledger.sales,
      refund: p.ledger.refund,
      processing_fee: p.ledger.fees,
      production: p.ledger.production,
      shared_tools: p.ledger.sharedTools,
    });
    expect(usd(view.ledger.currencies[0]!.afterListedCostsMinor)).toBe(p.afterListedCosts);
    expect([view.tiles!.capMinor, view.tiles!.fixedMinor, view.tiles!.workMinor, view.tiles!.uncommittedMinor].map(whole)).toEqual([
      p.budget.cap,
      p.budget.sharedTools,
      p.budget.clipsSpend,
      p.budget.uncommitted,
    ]);
    expect(String(view.tiles!.settledClips)).toBe(p.clips);
    expect(new Set(view.reservations.map((r) => usd(r.committedMinor)))).toEqual(new Set([p.clipCost]));

    const tiles = await consoleTiles(pilot);
    expect(`${tiles.linkedOrders} / ${tiles.paidOrders}`).toBe(p.queue.linked);
    expect(whole(tiles.budgetTile!.amountMinor)).toBe(p.queue.unusedBudget);
    expect(String(tiles.offersOnHold)).toBe(p.queue.offersOnHold);
    const queue = await ownerQueue(pilot, { schedule: false });
    expect(queue.items.map((i) => [i.chip, i.title, i.body, i.action.label])).toEqual(QUEUE_ITEMS.map((i) => [i.chip, i.title, i.body, i.action]));
  });

  it('presenter comparison', async () => {
    const cmp = await presenterComparison(comparison, { period: COMPARISON_PERIOD });
    for (const figures of COMPARISON_FIGURES.presenters) {
      const row = cmp.rows.find((r) => r.name === figures.name)!;
      const money = row.money[0]!;
      expect([count(row.views), count(row.clicks), count(row.orders), usd(money.mediaCostMinor), usd(money.contributionMinor)]).toEqual([
        figures.views,
        figures.clicks,
        figures.orders,
        figures.production,
        figures.left,
      ]);
      expect(usd(money.feesMinor / row.orders!)).toBe(COMPARISON_FIGURES.feePerOrder);
    }
    expect(usd(cmp.leaders[0]!.gapMinor)).toBe(COMPARISON_FIGURES.gap);
  });
});
