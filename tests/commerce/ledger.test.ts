/**
 * B4 monthly ledger, sales summary, seller feed import (O9, A2) and order feed health (Q4).
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { attentionItems } from '@/db/schema';
import { DAY, HOUR } from '@/lib/time';
import {
  creativeOrderCounts,
  importSellerFeed,
  monthPostings,
  monthlyLedger,
  orderFeedHealth,
  parseSellerFeedCsv,
  payMockCheckout,
  refundOrder,
  salesSummary,
  sellerFeedSummary,
  watchOrderFeed,
} from '@/server/commerce';
import { approveBudget, reserveCost, settleCost } from '@/server/core';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asRole, asSystem, fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, drain, setupShop } from './helpers';

attachTestDb();

describe('monthly ledger (B4)', () => {
  it('reproduces the Monday Map month: $132.30 after listed costs', async () => {
    const clock = fixedClock('2026-12-03T16:00:00.000Z');
    // The Monday Map figures are simulated sample data: they live in the sample workspace, where
    // mock-provider payments are the sales (in a real workspace they are test payments, not money).
    const shop = await setupShop(clock, { isDemo: true });
    const { ctx } = shop;
    await approveBudget(ctx, { period: '2026-12', capMinor: 9900, fixedMinor: 3000 });
    for (let i = 0; i < 12; i++) {
      const reserved = await reserveCost(ctx, { taskKey: `render:test:${i}`, purpose: 'Finished clip', estimateMaxMinor: 250, quote: { unit: 250 } });
      if (!reserved.ok) throw new Error(reserved.hold.message);
      await settleCost(ctx, reserved.reservation.id, { actualMinor: 250 });
    }
    const ids: string[] = [];
    for (let i = 0; i < 18; i++) {
      clock.advance(HOUR);
      const { orderId } = await checkout(shop, null);
      await payMockCheckout(orderId, {}, { now: clock.now });
      ids.push(orderId);
    }
    await drain(shop);
    await refundOrder(ctx, ids[4]!, { amountMinor: 1200, requestKey: 'full-refund-1' });

    const month = await monthlyLedger(ctx, '2026-12');
    expect(month.currencies).toHaveLength(1);
    const usd = month.currencies[0]!;
    const lines = Object.fromEntries(usd.lines.map((l) => [l.kind, l.amountMinor]));
    expect(lines).toEqual({ sale: 21600, refund: -1200, processing_fee: -1170, production: -3000, shared_tools: -3000 });
    expect(usd.afterListedCostsMinor).toBe(13230);
    expect(usd.lines.find((l) => l.kind === 'processing_fee')).toMatchObject({ entries: 18, label: 'observed' });

    const summary = await salesSummary(ctx, { period: '2026-12' });
    expect(summary).toMatchObject({
      paidOrders: 18,
      grossMinor: 21600,
      refundedMinor: 1200,
      feesMinor: 1170,
      fullRefunds: 1,
      linkedOrders: 0,
      currency: 'USD',
      evidence: { grossMinor: 'observed', feesMinor: 'observed' },
    });
    expect((await salesSummary(ctx, { period: '2026-12', campaignId: shop.campaignId })).paidOrders).toBe(0);
    expect((await monthlyLedger(ctx, '2026-11')).currencies).toEqual([]);
  });
});

describe('month postings and per-creative order counts (exports for measurement)', () => {
  it('give the money postings monthlyLedger adds up and the counts salesSummary gives per creative', async () => {
    const clock = fixedClock('2026-12-03T16:00:00.000Z');
    const shop = await setupShop(clock, { isDemo: true });
    const { ctx } = shop;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      const { sessionRef } = await clickAndVisit(shop, 'granted');
      const { orderId } = await checkout(shop, sessionRef);
      await payMockCheckout(orderId, {}, { now: clock.now });
      ids.push(orderId);
    }
    clock.advance(HOUR);
    const { orderId: unlinked } = await checkout(shop, null);
    await payMockCheckout(unlinked, {}, { now: clock.now });
    await drain(shop);
    await refundOrder(ctx, ids[0]!, { amountMinor: 1200, requestKey: 'full-refund-c1' });
    await refundOrder(ctx, ids[1]!, { amountMinor: 300, requestKey: 'part-refund-c1' });

    const postings = await monthPostings(ctx, '2026-12');
    const ledger = await monthlyLedger(ctx, '2026-12');
    expect(postings.reduce((t, p) => t + p.amountMinor, 0)).toBe(ledger.currencies[0]!.afterListedCostsMinor);
    expect(postings.filter((p) => p.kind === 'sale').map((p) => p.orderId).sort()).toEqual([...ids, unlinked].sort());
    expect(postings.filter((p) => p.kind === 'sale' && p.creativeId === shop.creativeId)).toHaveLength(3);

    const counts = await creativeOrderCounts(ctx, '2026-12');
    const viaSummary = await salesSummary(ctx, { period: '2026-12', creativeId: shop.creativeId });
    expect(counts).toEqual([{ creativeId: shop.creativeId, paidOrders: viaSummary.paidOrders, fullRefunds: viaSummary.fullRefunds }]);
    expect(counts[0]).toMatchObject({ paidOrders: 3, fullRefunds: 1 });
    expect(await creativeOrderCounts(ctx, '2026-11')).toEqual([]);
  });

  it('leave test-mode payments of a real workspace out', async () => {
    const clock = fixedClock('2026-12-03T16:00:00.000Z');
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop, 'granted');
    const { orderId } = await checkout(shop, sessionRef);
    await payMockCheckout(orderId, {}, { now: clock.now });
    await drain(shop);
    expect((await monthlyLedger(shop.ctx, '2026-12')).testEntries).toBeGreaterThan(0);
    expect((await monthPostings(shop.ctx, '2026-12')).filter((p) => p.orderId === orderId)).toEqual([]);
    expect(await creativeOrderCounts(shop.ctx, '2026-12')).toEqual([]);
  });
});

describe('seller feed (O9)', () => {
  it('keeps pending, approved and reversed apart, recognizes approved commission and preserves reversals', async () => {
    const clock = fixedClock('2026-12-05T12:00:00.000Z');
    const shop = await setupShop(clock);
    const csv = [
      'reference_id,status,amount,currency,date,customer_email,link_id',
      `A-1,approved,4.50,USD,2026-12-01,someone@example.test,${shop.linkSlug}`,
      'A-2,pending,4.50,USD,2026-12-02,x@example.test,',
      'A-3,approved,4.50,USD,2026-12-02,,',
      'A-4,whatever,1,USD,2026-12-02,,',
    ].join('\n');
    const parsed = parseSellerFeedCsv(csv);
    expect(parsed.records).toHaveLength(3);
    expect(parsed.errors).toEqual([{ line: 5, message: expect.stringContaining('Unknown status') }]);
    expect(JSON.stringify(parsed.records)).not.toContain('example.test');

    const first = await importSellerFeed(shop.ctx, { productId: shop.productId, records: parsed.records, source: 'upload' });
    expect(first).toMatchObject({ created: 3, approvedMinor: { USD: 900 } });
    const again = await importSellerFeed(shop.ctx, { productId: shop.productId, records: parsed.records, source: 'upload' });
    expect(again).toMatchObject({ created: 0, unchanged: 3, approvedMinor: {} });

    clock.advance(2 * DAY);
    const later = parseSellerFeedCsv(['reference_id,status,amount,date', 'A-1,reversed,4.50,2026-12-01', 'A-2,approved,4.50,2026-12-02', 'A-3,pending,4.50,2026-12-02'].join('\n'));
    const second = await importSellerFeed(asSystem(shop.ctx), { productId: shop.productId, records: later.records, source: 'job' });
    expect(second).toMatchObject({ updated: 2, unchanged: 1, approvedMinor: { USD: 450 }, reversedMinor: { USD: 450 } });

    const [summary] = await sellerFeedSummary(shop.ctx);
    expect(summary).toMatchObject({ approved: { count: 2, amountMinor: 900 }, reversed: { count: 1, amountMinor: 450 }, pending: { count: 0 }, unassigned: 2 });
    const month = await monthlyLedger(shop.ctx, '2026-12');
    const lines = Object.fromEntries(month.currencies[0]!.lines.map((l) => [l.kind, l]));
    expect(lines.commission).toMatchObject({ amountMinor: 1350, entries: 3, label: 'self_reported' });
    expect(lines.commission_reversal).toMatchObject({ amountMinor: -450, entries: 1 });
    expect(month.currencies[0]!.afterListedCostsMinor).toBe(900);
    await expect(importSellerFeed(asRole(shop.ctx, 'editor'), { productId: shop.productId, records: [], source: 'upload' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('order feed health (Q4)', () => {
  it('is missing before any sale, ok while events arrive, and flags a quiet feed', async () => {
    const clock = fixedClock('2026-12-01T12:00:00.000Z');
    const shop = await setupShop(clock);
    expect(await orderFeedHealth(shop.ctx)).toMatchObject({ status: 'missing', salesRecommendationsAllowed: false });

    for (let i = 0; i < 20; i++) {
      clock.advance(DAY / 2);
      const { orderId } = await checkout(shop, null);
      await payMockCheckout(orderId, {}, { now: clock.now });
    }
    expect(await orderFeedHealth(shop.ctx)).toMatchObject({ status: 'ok', salesRecommendationsAllowed: true, source: 'owned_checkout' });

    clock.advance(4 * DAY);
    const quiet = await watchOrderFeed(asSystem(shop.ctx));
    expect(quiet).toMatchObject({ status: 'quiet', salesRecommendationsAllowed: false, eventsInWindow: 0 });
    const flagged = await shop.ctx.db((tx) =>
      tx.select().from(attentionItems).where(and(eq(attentionItems.workspaceId, shop.ctx.workspaceId), eq(attentionItems.dedupeKey, 'order_feed_quiet'))),
    );
    expect(flagged[0]).toMatchObject({ kind: 'held', status: 'open' });

    const { orderId } = await checkout(shop, null);
    await payMockCheckout(orderId, {}, { now: clock.now });
    expect((await watchOrderFeed(asSystem(shop.ctx))).status).toBe('ok');
    const resolved = await shop.ctx.db((tx) =>
      tx.select().from(attentionItems).where(and(eq(attentionItems.workspaceId, shop.ctx.workspaceId), eq(attentionItems.dedupeKey, 'order_feed_quiet'))),
    );
    expect(resolved[0]?.status).toBe('resolved');
  });
});
