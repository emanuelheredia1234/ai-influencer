/**
 * T1 / MM-001 end to end with the mock provider (REQUIREMENTS T1, O1–O7, B4 shape):
 * link L1 → page version B → checkout → paid event delivered twice → one order paid, one
 * entitlement, one delivery, gross $12 → $3 partial refund delivered twice with one refund id
 * → net $9 → full trace by order id.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { deliveries, entitlements, ledgerEntries, orders, paymentEvents, refunds } from '@/db/schema';
import { getOrder, getOrderTrace, monthlyLedger, salesSummary } from '@/server/commerce';
import { listSimulatedEmails } from '@/server/providers/email';
import { mockPay, mockRefund } from '@/server/providers/payments';
import { getAttribution } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop } from './helpers';

attachTestDb({ postgres: true });

describe('MM-001 (T1)', () => {
  it('balances end to end and is traceable by order id', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    // The Monday Map figures are simulated sample data: they live in the sample workspace, where
    // mock-provider payments are the sales (in a real workspace they are test payments, not money).
    const shop = await setupShop(clock, { isDemo: true });
    const { ctx } = shop;

    // Publish artifact: C1 / B03 / P1 map to link L1; a test click opens version B.
    const { sessionRef, clickId } = await clickAndVisit(shop);
    expect(clickId).toMatch(/^clk_/);
    expect(sessionRef.split('.')[1]).toBe(shop.versionB);

    // Checkout: the server attaches the internal order reference to the $12 purchase.
    clock.advance(60_000);
    const started = await checkout(shop, sessionRef);
    expect(started.orderNumber).toBe('MM-001');
    expect(started.redirectUrl).toBe(`https://studio.example.test/checkout/mock/${started.orderId}`);
    const again = await checkout(shop, sessionRef);
    expect(again).toMatchObject({ orderId: started.orderId, reused: true });

    const before = await getOrder(ctx, started.orderId);
    expect(before?.order).toMatchObject({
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
    const paid = await mockPay(ctx, sid, { email: 'buyer@example.test' });
    const first = await deliver(shop, paid);
    const second = await deliver(shop, await mockPay(ctx, sid));
    expect(first.status).toBe('accepted');
    expect(second).toMatchObject({ status: 'duplicate', eventId: first.eventId, deliveries: 2 });
    await drain(shop);

    const rows = await ctx.db(async (tx) => ({
      orders: await tx.select().from(orders).where(eq(orders.workspaceId, ctx.workspaceId)),
      entitlements: await tx.select().from(entitlements).where(eq(entitlements.orderId, started.orderId)),
      deliveries: await tx.select().from(deliveries).where(eq(deliveries.orderId, started.orderId)),
      events: await tx.select().from(paymentEvents).where(eq(paymentEvents.orderId, started.orderId)),
    }));
    expect(rows.orders).toHaveLength(1);
    expect(rows.orders[0]).toMatchObject({ status: 'paid', number: 'MM-001', refundedMinor: 0, feeMinor: 65, feeLabel: 'observed' });
    expect(rows.entitlements).toHaveLength(1);
    expect(rows.deliveries).toHaveLength(1);
    expect(rows.deliveries[0]).toMatchObject({ kind: 'initial', channel: 'email' });
    expect(rows.events).toHaveLength(1);
    expect(rows.events[0]).toMatchObject({ status: 'processed', deliveries: 2 });
    const paidAt = rows.orders[0]!.paidAt;

    // The buyer is emailed the order page, not their address in any log.
    const emails = await listSimulatedEmails(ctx, { orderId: started.orderId });
    expect(emails).toHaveLength(1);
    expect(emails[0]!.text).toContain(`/order/${rows.orders[0]!.publicToken}`);

    let summary = await salesSummary(ctx, { period: '2026-12' });
    expect(summary).toMatchObject({ paidOrders: 1, grossMinor: 1200, refundedMinor: 0, linkedOrders: 1, currency: 'USD' });

    // Adjustment: a $3 partial refund recorded twice with the same refund id.
    clock.advance(3_600_000);
    const refund = await mockRefund(ctx, sid, { providerRefundId: 're_mm001_1', amountMinor: 300 });
    const refundAgain = await mockRefund(ctx, sid, { providerRefundId: 're_mm001_1', amountMinor: 300 });
    expect(refundAgain).toEqual(refund);
    await deliver(shop, refund);
    await deliver(shop, refundAgain);
    await drain(shop);

    const after = await getOrder(ctx, started.orderId);
    expect(after?.order).toMatchObject({ status: 'paid', refundedMinor: 300, paidAt });
    expect(after?.netMinor).toBe(900);
    expect(after?.refunds).toHaveLength(1);
    const refundRows = await ctx.db((tx) => tx.select().from(refunds).where(eq(refunds.orderId, started.orderId)));
    expect(refundRows).toHaveLength(1);

    const ledger = await ctx.db((tx) =>
      tx.select().from(ledgerEntries).where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.orderId, started.orderId))),
    );
    const byKind = Object.fromEntries(ledger.map((l) => [l.kind, l.amountMinor]));
    expect(ledger).toHaveLength(3);
    expect(byKind).toEqual({ sale: 1200, refund: -300, processing_fee: -65 });
    // Net sales after refunds are $9 before fees.
    expect(byKind.sale! + byKind.refund!).toBe(900);
    expect(ledger.find((l) => l.kind === 'sale')).toMatchObject({ campaignId: shop.campaignId, creativeId: shop.creativeId });

    const month = await monthlyLedger(ctx, '2026-12');
    expect(month.currencies).toHaveLength(1);
    expect(month.currencies[0]!.afterListedCostsMinor).toBe(1200 - 300 - 65);

    summary = await salesSummary(ctx, { period: '2026-12', creativeId: shop.creativeId });
    expect(summary).toMatchObject({ paidOrders: 1, grossMinor: 1200, refundedMinor: 300, feesMinor: 65, fullRefunds: 0, linkedOrders: 1 });

    // Attribution: credited to link L1.
    const attribution = await getAttribution(ctx, started.orderId);
    expect(attribution).toMatchObject({ status: 'linked', linkId: shop.linkId, creativeId: shop.creativeId, campaignId: shop.campaignId });

    // Every step is traceable by order id ("Inspect event history").
    const trace = await getOrderTrace(ctx, started.orderId);
    const actions = trace.map((t) => t.action);
    for (const expected of [
      'checkout.started',
      'order.awaiting_payment',
      'checkout.session.completed',
      'order.paid',
      'entitlement.granted',
      'delivery.created',
      'delivery.initial',
      'delivery.sent',
      'ledger.sale',
      'ledger.processing_fee',
      'refund.created',
      'refund.recorded',
      'refund.succeeded',
      'ledger.refund',
      'attribution.linked',
    ]) {
      expect(actions, expected).toContain(expected);
    }
    const times = trace.map((t) => t.at.getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(actions.indexOf('checkout.started')).toBeLessThan(actions.indexOf('order.paid'));
    expect(actions.indexOf('order.paid')).toBeLessThan(actions.indexOf('refund.recorded'));
    expect(trace.find((t) => t.action === 'checkout.session.completed')?.title).toContain('2 times');
    // No personal data in the trail.
    expect(JSON.stringify(trace)).not.toContain('buyer@example.test');
  });
});
