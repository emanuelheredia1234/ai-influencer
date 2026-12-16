/**
 * Follow-up tests for the review findings (R1–R5): the correct behavior next to each fix.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ledgerEntries, orders, paymentEvents, refunds } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { MINUTE } from '@/lib/time';
import {
  getMockCheckout,
  getOrder,
  getOrderTrace,
  ingestPaymentEvent,
  monthlyLedger,
  payMockCheckout,
  reconcileOrder,
  salesSummary,
} from '@/server/commerce';
import { saveCredential } from '@/server/providers/credentials';
import { mockPay, mockRefund, signStripeTestPayload } from '@/server/providers/payments';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop } from './helpers';

attachTestDb({ postgres: true });

describe('R1: refund ids are unique per workspace', () => {
  it('the same refund id in two workspaces gives each its own refund row and ledger line', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shops = [await setupShop(clock, { name: 'One', isDemo: true }), await setupShop(clock, { name: 'Two', isDemo: true })];
    for (const shop of shops) {
      const { orderId } = await checkout(shop, null);
      const sid = await sessionIdOf(shop, orderId);
      await deliver(shop, await mockPay(shop.ctx, sid));
      await drain(shop);
      await deliver(shop, await mockRefund(shop.ctx, sid, { providerRefundId: 're_shared_1', amountMinor: 500 }));
      await drain(shop);
      const rows = await shop.ctx.db((tx) => tx.select().from(refunds).where(eq(refunds.orderId, orderId)));
      expect(rows).toHaveLength(1);
      const ledger = await shop.ctx.db((tx) =>
        tx.select().from(ledgerEntries).where(and(eq(ledgerEntries.orderId, orderId), eq(ledgerEntries.kind, 'refund'))),
      );
      expect(ledger.map((l) => l.amountMinor)).toEqual([-500]);
      expect((await salesSummary(shop.ctx, { period: '2026-12' })).refundedMinor).toBe(500);
    }
  });
});

describe('R2: events are adopted only into the workspace that signed them', () => {
  it('an event signed with a workspace\'s own secret still reaches that workspace\'s own order', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    await shop.ctx.db((tx) => tx.update(orders).set({ provider: 'stripe', providerSessionId: null, checkoutUrl: null }).where(eq(orders.id, orderId)));
    const secret = 'whsec_own_review_secret_456';
    await saveCredential(shop.ctx, 'stripe_webhook', secret);
    const body = JSON.stringify({
      id: 'evt_own_signed_1',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(clock.now().getTime() / 1000),
      data: { object: { object: 'checkout.session', id: 'cs_own_1', client_reference_id: orderId } },
    });
    const headers = { 'stripe-signature': signStripeTestPayload(body, secret, Math.floor(clock.now().getTime() / 1000)) };
    const ingested = await ingestPaymentEvent('stripe', body, headers, { workspaceHint: shop.ctx.workspaceId, now: clock.now() });
    expect(ingested.status).toBe('accepted');
    expect(ingested.workspaceId).toBe(shop.ctx.workspaceId);
    const [row] = await shop.ctx.db((tx) => tx.select().from(paymentEvents).where(eq(paymentEvents.id, ingested.eventId)));
    expect(row?.signedWorkspaceId).toBe(shop.ctx.workspaceId);
  });

  it('an injected event stays unmatched and outside the victim\'s history after a redelivery too', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const victim = await setupShop(clock, { name: 'Victim' });
    const attacker = await setupShop(clock, { name: 'Attacker' });
    const { orderId } = await checkout(victim, null);
    await victim.ctx.db((tx) => tx.update(orders).set({ provider: 'stripe', providerSessionId: null, checkoutUrl: null }).where(eq(orders.id, orderId)));
    const secret = 'whsec_attacker_review_secret_789';
    await saveCredential(attacker.ctx, 'stripe_webhook', secret);
    const body = JSON.stringify({
      id: 'evt_injected_twice',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(clock.now().getTime() / 1000),
      data: { object: { object: 'checkout.session', id: 'cs_fake_2', client_reference_id: orderId } },
    });
    const headers = { 'stripe-signature': signStripeTestPayload(body, secret, Math.floor(clock.now().getTime() / 1000)) };
    await ingestPaymentEvent('stripe', body, headers, { workspaceHint: attacker.ctx.workspaceId, now: clock.now() });
    await ingestPaymentEvent('stripe', body, headers, { workspaceHint: attacker.ctx.workspaceId, now: clock.now() });
    await reconcileOrder(victim.ctx, orderId);
    const detail = await getOrder(victim.ctx, orderId);
    expect(detail?.events.map((e) => e.providerEventId)).not.toContain('evt_injected_twice');
    const trace = await getOrderTrace(victim.ctx, orderId);
    expect(trace.map((t) => t.action)).not.toContain('payment_event.adopted');
  });
});

describe('R3: test-mode payments in a real workspace', () => {
  it('are kept on the order and its ledger rows, but left out of sales and the monthly ledger', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    await payMockCheckout(orderId, {}, { now: clock.now });
    await drain(shop);
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).toBe('paid');
    const summary = await salesSummary(shop.ctx, { period: '2026-12' });
    expect(summary).toMatchObject({ paidOrders: 0, grossMinor: 0, testOrders: 1 });
    const month = await monthlyLedger(shop.ctx, '2026-12');
    expect(month.currencies).toEqual([]);
    expect(month.testEntries).toBe(2);
    const trace = await getOrderTrace(shop.ctx, orderId);
    expect(trace.map((t) => t.action)).toContain('order.test_payment');
  });

  it('only a signed-in member of a real shop can complete a simulated payment; the sample workspace is open', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const other = await setupShop(clock, { name: 'Elsewhere' });
    const { orderId } = await checkout(shop, null);
    expect((await getMockCheckout(orderId, { now: clock.now, viewer: { workspaceId: null, role: null } }))?.payAllowed).toBe(false);
    await expect(payMockCheckout(orderId, {}, { now: clock.now, viewer: { workspaceId: null, role: null } })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(payMockCheckout(orderId, {}, { now: clock.now, viewer: { workspaceId: other.ctx.workspaceId, role: 'owner' } })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect((await getOrder(shop.ctx, orderId))?.order.status).toBe('awaiting_payment');
    expect((await getMockCheckout(orderId, { now: clock.now, viewer: { workspaceId: shop.ctx.workspaceId, role: 'owner' } }))?.payAllowed).toBe(true);
    await payMockCheckout(orderId, {}, { now: clock.now, viewer: { workspaceId: shop.ctx.workspaceId, role: 'owner' } });
    expect((await getOrder(shop.ctx, orderId))?.order.status).toBe('paid');

    const demo = await setupShop(clock, { name: 'Sample', isDemo: true });
    const sample = await checkout(demo, null);
    expect((await getMockCheckout(sample.orderId, { now: clock.now, viewer: { workspaceId: null, role: null } }))?.payAllowed).toBe(true);
    await payMockCheckout(sample.orderId, {}, { now: clock.now, viewer: { workspaceId: null, role: null } });
    expect((await getOrder(demo.ctx, sample.orderId))?.order.status).toBe('paid');
  });
});

describe('R5: intent window', () => {
  it('a submit more than 30 minutes after the first order starts a new order', async () => {
    const clock = fixedClock('2026-12-01T17:10:00.000Z');
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop);
    const first = await checkout(shop, sessionRef);
    clock.advance(25 * MINUTE);
    const again = await checkout(shop, sessionRef);
    expect(again.orderId).toBe(first.orderId);
    clock.advance(10 * MINUTE);
    const later = await checkout(shop, sessionRef);
    expect(later.orderId).not.toBe(first.orderId);
  });
});
