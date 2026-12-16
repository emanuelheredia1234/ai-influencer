/**
 * Currencies are never mixed (L5), missing data stays blank (A6), workspaces are isolated
 * (R2), a missing feed disables the recommendation, and held offers are counted (Q2).
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { clicks, offerVersions } from '@/db/schema';
import { newId } from '@/lib/ids';
import { consoleTiles, dashboard, funnelTable, portfolio, presenterComparison, recommendation } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestLink, createTestOfferVersion, createTestProduct } from '../helpers/records';
import { links } from '@/db/schema';
import { NOW, PERIOD, seedMondayMap, seedOrder } from './helpers';

attachTestDb({ postgres: true });

describe('currency separation (L5)', () => {
  it('a EUR order gets its own block; USD figures are unchanged and each reconciles', async () => {
    const clock = fixedClock(NOW);
    const shop = await seedMondayMap(clock, { name: 'Two currencies' });
    await seedOrder(shop.ctx, {
      productId: shop.productId,
      offerId: shop.offerId,
      spec: {
        credit: { kind: 'none' },
        amountMinor: 1100,
        currency: 'EUR',
        paidAt: new Date('2026-12-19T10:00:00Z'),
      },
    });
    const dash = await dashboard(shop.ctx, { period: PERIOD });
    expect(dash.currencies.map((c) => c.currency)).toEqual(['USD', 'EUR']);
    const [usd, eur] = dash.currencies as [(typeof dash.currencies)[number], (typeof dash.currencies)[number]];
    expect(usd.contributionMinor).toBe(13230);
    expect(usd.paidOrders).toBe(18);
    expect(eur.contributionMinor).toBe(1100 - 65);
    expect(eur.paidOrders).toBe(1);
    expect(eur.approaches).toEqual([]);
    expect(eur.excludes.lines).toEqual([expect.objectContaining({ key: 'unlinked', amountMinor: 1035 })]);
    expect(eur.excludes.reconciles).toBe(true);
    expect(usd.excludes.reconciles).toBe(true);

    const view = await portfolio(shop.ctx, { period: PERIOD });
    expect(view.totals).toEqual([
      {
        currency: 'USD',
        afterListedCostsMinor: 13230,
        reconciles: true,
        evidence: 'observed',
      },
      {
        currency: 'EUR',
        afterListedCostsMinor: 1035,
        reconciles: true,
        evidence: 'observed',
      },
    ]);
  });
});

describe('missing data stays blank (A6)', () => {
  it('a new workspace shows blanks, not zeros, and the recommendation is disabled by the missing feed', async () => {
    const clock = fixedClock(NOW);
    const { ctx } = await createTestWorkspace({
      name: 'Empty shop',
      now: clock.now,
    });
    const dash = await dashboard(ctx, { period: PERIOD });
    expect(dash.currencies).toHaveLength(1);
    expect(dash.currencies[0]).toMatchObject({
      currency: 'USD',
      contributionMinor: null,
      paidOrders: null,
      fullRefunds: null,
      linked: null,
      salesEvidence: 'unknown',
    });
    expect(dash.conversion).toEqual([]);

    const rec = await recommendation(ctx, { period: PERIOD });
    expect(rec.status).toBe('disabled');
    expect(rec.feed.status).toBe('missing');
    expect(rec.disabledReason).toMatch(/No verified order feed/);

    const tiles = await consoleTiles(ctx);
    expect(tiles).toMatchObject({
      linkedOrders: null,
      paidOrders: null,
      unusedBudgetLastPeriod: null,
      offersOnHold: 0,
    });
  });

  it('an external-only link has clicks but unknown sessions, starts and purchases', async () => {
    const clock = fixedClock(NOW);
    const { ctx } = await createTestWorkspace({
      name: 'Clicks only',
      now: clock.now,
    });
    const productId = await createTestProduct(ctx, 'CoreFit30');
    const campaignId = await createTestCampaign(ctx, productId);
    const creativeId = await createTestCreative(ctx, campaignId, 'published');
    const linkId = await createTestLink(ctx);
    await ctx.db(async (tx) => {
      await tx.update(links).set({ creativeId, campaignId }).where(eq(links.id, linkId));
      await tx.insert(clicks).values(
        Array.from({ length: 7 }, (_, i) => ({
          id: newId('click'),
          workspaceId: ctx.workspaceId,
          linkId,
          occurredAt: new Date(Date.parse('2026-12-05T12:00:00Z') + i * 60_000),
        })),
      );
    });
    const funnel = await funnelTable(ctx, { period: PERIOD });
    expect(funnel.rows).toHaveLength(1);
    expect(funnel.rows[0]).toMatchObject({
      views: null,
      clicks: 7,
      sessions: null,
      starts: null,
      paid: null,
      refunds: null,
      conversion: null,
    });
    expect(funnel.rows[0]!.labels).toMatchObject({
      views: 'unknown',
      clicks: 'observed',
      sessions: 'unknown',
      paid: 'unknown',
    });
    expect(funnel.clicksVsSessionsNote).toBeNull();
    const cmp = await presenterComparison(ctx, { period: PERIOD });
    expect(cmp.rows[0]).toMatchObject({
      name: 'No presenter',
      clicks: 7,
      orders: null,
      money: [],
    });
    const view = await portfolio(ctx, { period: PERIOD });
    expect(view.products[0]!.campaigns[0]).toMatchObject({
      outcomeValue: null,
      outcomeEvidence: 'unknown',
    });
  });
});

describe('isolation (R2, F6)', () => {
  it('another workspace sees none of the Monday Map figures, even by campaign id', async () => {
    const clock = fixedClock(NOW);
    const shop = await seedMondayMap(clock, { name: 'Isolated shop' });
    const { ctx: other } = await createTestWorkspace({
      name: 'Other shop',
      now: clock.now,
    });
    const dash = await dashboard(other, { period: PERIOD });
    expect(dash.currencies[0]!.contributionMinor).toBeNull();
    expect(dash.funnel.rows).toEqual([]);
    expect(
      (
        await funnelTable(other, {
          period: PERIOD,
          campaignId: shop.campaignId,
        })
      ).rows,
    ).toEqual([]);
    expect((await portfolio(other, { period: PERIOD })).products).toEqual([]);
    expect((await consoleTiles(other)).paidOrders).toBeNull();
    // And the shop's own figures are untouched by the other workspace.
    expect((await dashboard(shop.ctx, { period: PERIOD })).currencies[0]!.contributionMinor).toBe(13230);
  });
});

describe('offers on hold (Q2)', () => {
  it('counts each product with a held or price-suppressed live offer once', async () => {
    const clock = fixedClock(NOW);
    const { ctx } = await createTestWorkspace({
      name: 'Held offers',
      now: clock.now,
    });
    const a = await createTestProduct(ctx, 'Monday Map');
    const held = await createTestOfferVersion(ctx, a, 'approved');
    const alsoHeld = await createTestOfferVersion(ctx, a, 'on_hold');
    const b = await createTestProduct(ctx, 'PaintPro');
    await createTestOfferVersion(ctx, b, 'approved');
    const old = await createTestOfferVersion(ctx, b, 'superseded');
    await ctx.db(async (tx) => {
      await tx.update(offerVersions).set({ priceCopySuppressed: true }).where(eq(offerVersions.id, held));
      await tx.update(offerVersions).set({ priceCopySuppressed: true }).where(eq(offerVersions.id, old));
    });
    expect(alsoHeld).toBeTruthy();
    expect((await consoleTiles(ctx)).offersOnHold).toBe(1);
  });
});
