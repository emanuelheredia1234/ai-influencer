/**
 * Release test T1 / MM-001 (release 03 exit: "the T1 test balances, including a missing source
 * and a duplicate event"):
 *
 *   C1 / N1 / B03 / P1 → link L1 → a test click opens page version B → one eligible session
 *   starts checkout → the server attaches the order reference to the $12 purchase → the paid
 *   event arrives twice → one order paid, one entitlement, one delivery, gross $12 → a $3
 *   partial refund recorded twice with one refund id → net $9 before fees → every step is
 *   traceable by order id. A second buyer with no tracked link stays visible as unlinked.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { deliveries, entitlements, ledgerEntries, orders, paymentEvents, refunds } from '@/db/schema';
import { getOrder, getOrderTrace, monthlyLedger, salesSummary } from '@/server/commerce';
import { mockPay, mockRefund } from '@/server/providers/payments';
import { getAttribution, listUnlinkedOrders } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop } from '../commerce/helpers';

attachTestDb({ postgres: true });

describe('release: MM-001 (T1)', () => {
  it('balances end to end, with a duplicate paid event, a repeated refund and a buyer with no source', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    // Mock-provider payments count as sales in a sample workspace (Monday Map is sample data).
    const shop = await setupShop(clock, { isDemo: true });
    const { ctx } = shop;

    // Publish artifact: the campaign's video and placement map to link L1; a click opens version B.
    const { sessionRef, clickId } = await clickAndVisit(shop);
    expect(clickId).toMatch(/^clk_/);
    expect(sessionRef.split('.')[1]).toBe(shop.versionB);

    // Checkout: one local order per checkout intent, price resolved on the server.
    clock.advance(60_000);
    const started = await checkout(shop, sessionRef);
    expect(started.orderNumber).toBe('MM-001');
    expect((await checkout(shop, sessionRef)).orderId).toBe(started.orderId);
    expect((await getOrder(ctx, started.orderId))?.order).toMatchObject({
      status: 'awaiting_payment',
      amountMinor: 1200,
      currency: 'USD',
      linkId: shop.linkId,
      campaignId: shop.campaignId,
      creativeId: shop.creativeId,
      landingPageVersionId: shop.versionB,
    });

    // Payment events: the paid event delivered twice.
    clock.advance(120_000);
    const sid = await sessionIdOf(shop, started.orderId);
    const first = await deliver(shop, await mockPay(ctx, sid, { email: 'buyer@example.test' }));
    const second = await deliver(shop, await mockPay(ctx, sid));
    expect(first.status).toBe('accepted');
    expect(second).toMatchObject({ status: 'duplicate', eventId: first.eventId });
    await drain(shop);

    const counts = await ctx.db(async (tx) => ({
      orders: await tx.select().from(orders).where(eq(orders.workspaceId, ctx.workspaceId)),
      entitlements: await tx.select().from(entitlements).where(eq(entitlements.orderId, started.orderId)),
      deliveries: await tx.select().from(deliveries).where(eq(deliveries.orderId, started.orderId)),
      events: await tx.select().from(paymentEvents).where(eq(paymentEvents.orderId, started.orderId)),
    }));
    expect(counts.orders).toHaveLength(1);
    expect(counts.orders[0]).toMatchObject({ status: 'paid', refundedMinor: 0 });
    expect(counts.entitlements).toHaveLength(1);
    expect(counts.deliveries).toHaveLength(1);
    expect(counts.events).toHaveLength(1);
    expect(await salesSummary(ctx, { period: '2026-12' })).toMatchObject({ paidOrders: 1, grossMinor: 1200, linkedOrders: 1 });

    // Adjustment: a $3 partial refund recorded twice with the same refund id.
    clock.advance(3_600_000);
    const refund = await mockRefund(ctx, sid, { providerRefundId: 're_mm001_1', amountMinor: 300 });
    await deliver(shop, refund);
    await deliver(shop, await mockRefund(ctx, sid, { providerRefundId: 're_mm001_1', amountMinor: 300 }));
    await drain(shop);
    const after = await getOrder(ctx, started.orderId);
    expect(after?.order).toMatchObject({ status: 'paid', refundedMinor: 300 });
    expect(after?.netMinor).toBe(900);
    expect(await ctx.db((tx) => tx.select().from(refunds).where(eq(refunds.orderId, started.orderId)))).toHaveLength(1);

    const ledger = await ctx.db((tx) =>
      tx.select().from(ledgerEntries).where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.orderId, started.orderId))),
    );
    const byKind = Object.fromEntries(ledger.map((l) => [l.kind, l.amountMinor]));
    expect(byKind).toEqual({ sale: 1200, refund: -300, processing_fee: -65 });
    // Net sales after refunds: $9 before fees.
    expect(byKind.sale! + byKind.refund!).toBe(900);
    expect(await getAttribution(ctx, started.orderId)).toMatchObject({ status: 'linked', linkId: shop.linkId, creativeId: shop.creativeId });

    // Missing source: a buyer arrives with no tracked link. The sale counts; its source stays unknown.
    clock.advance(60_000);
    const anonymous = await checkout(shop, null);
    clock.advance(60_000);
    await deliver(shop, await mockPay(ctx, await sessionIdOf(shop, anonymous.orderId)));
    await drain(shop);
    expect((await getAttribution(ctx, anonymous.orderId))?.status).toBe('unlinked');
    expect((await listUnlinkedOrders(ctx)).map((u) => u.orderId)).toContain(anonymous.orderId);
    expect(await salesSummary(ctx, { period: '2026-12' })).toMatchObject({ paidOrders: 2, grossMinor: 2400, refundedMinor: 300, linkedOrders: 1 });
    const month = await monthlyLedger(ctx, '2026-12');
    expect(month.currencies[0]!.afterListedCostsMinor).toBe(2400 - 300 - 2 * 65);

    // Every step is traceable by order id ("Inspect event history").
    const actions = (await getOrderTrace(ctx, started.orderId)).map((t) => t.action);
    for (const expected of ['checkout.started', 'order.paid', 'entitlement.granted', 'delivery.sent', 'ledger.sale', 'refund.recorded', 'ledger.refund', 'attribution.linked']) {
      expect(actions, expected).toContain(expected);
    }
    expect(actions.indexOf('checkout.started')).toBeLessThan(actions.indexOf('order.paid'));
    expect(JSON.stringify(await getOrderTrace(ctx, started.orderId))).not.toContain('buyer@example.test');
  });
});
