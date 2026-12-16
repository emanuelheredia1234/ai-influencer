/**
 * Payment intake and reconciliation failure cases: O2 (verify, persist, dedupe, mismatch),
 * O3 (failed payment withholds delivery), O6 (refresh changes nothing), O7 (refund first),
 * F3 (consent declined still delivers), checkout refusals and owner refunds.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { attentionItems, deliveries, entitlements, offerVersions, orders, paymentEvents, refunds } from '@/db/schema';
import { hmacHex } from '@/lib/crypto';
import { MINUTE } from '@/lib/time';
import {
  failMockCheckout,
  getOrder,
  getPublicOrder,
  ingestPaymentEvent,
  payMockCheckout,
  reconcileOrder,
  refundOrder,
  reissueDelivery,
} from '@/server/commerce';
import { pauseWorkspace } from '@/server/core';
import { listSimulatedEmails } from '@/server/providers/email';
import { mockPay, mockRefund, PaymentWebhookError } from '@/server/providers/payments';
import { getAttribution } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asRole, asSystem, fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop, tamperMockSession } from './helpers';

attachTestDb();

function resign(event: { rawBody: string; headers: Record<string, string> }, workspaceId: string, timestamp: number) {
  const signature = hmacHex(`payments:mock-webhook:${workspaceId}`, `${timestamp}.${event.rawBody}`);
  return { ...event.headers, 'x-mock-signature': `t=${timestamp},v1=${signature}` };
}

describe('webhook intake', () => {
  it('stores a duplicate and a re-signed delivery once, and refuses a forged one', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    const event = await mockPay(shop.ctx, sid);

    const a = await deliver(shop, event);
    const b = await ingestPaymentEvent('mock', event.rawBody, resign(event, shop.ctx.workspaceId, 1_900_000_000), { now: clock.now() });
    expect(b).toMatchObject({ status: 'duplicate', eventId: a.eventId, deliveries: 2 });

    // A tampered body fails verification before anything is stored.
    const forged = event.rawBody.replace('"amount_total":1200', '"amount_total":1');
    await expect(ingestPaymentEvent('mock', forged, event.headers)).rejects.toBeInstanceOf(PaymentWebhookError);
    await expect(ingestPaymentEvent('mock', event.rawBody, {})).rejects.toBeInstanceOf(PaymentWebhookError);
    // Signed for another workspace's key.
    await expect(
      ingestPaymentEvent('mock', event.rawBody, resign(event, 'ws_aaaaaaaaaaaaaaaa', 1_900_000_000)),
    ).rejects.toBeInstanceOf(PaymentWebhookError);

    const stored = await shop.ctx.db((tx) => tx.select().from(paymentEvents).where(eq(paymentEvents.orderId, orderId)));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ deliveries: 2, signatureVerified: true, status: 'received' });
    await drain(shop);
    const order = await getOrder(shop.ctx, orderId);
    expect(order?.order.status).toBe('paid');
  });

  it('stores and flags an event for an unknown order, still accepting it', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    const event = await mockPay(shop.ctx, sid);
    // The order disappears from view (e.g. created in another process not yet committed).
    const rewritten = event.rawBody.replace(orderId, 'ord_zzzzzzzzzzzzzzzz').replace(sid, 'mcs_test_unknown');
    const headers = resign({ ...event, rawBody: rewritten }, shop.ctx.workspaceId, 1_900_000_000);
    const result = await ingestPaymentEvent('mock', rewritten, headers, { now: clock.now() });
    expect(result).toMatchObject({ status: 'unmatched', workspaceId: null, orderId: null });
    const flagged = await shop.ctx.db((tx) =>
      tx.select().from(attentionItems).where(and(eq(attentionItems.workspaceId, shop.ctx.workspaceId), eq(attentionItems.code, 'payment_event_unmatched'))),
    );
    expect(flagged).toHaveLength(1);
  });
});

describe('reconciliation', () => {
  it('O7: a refund event before the paid event is matched, and the later paid event does not erase it', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    const paid = await mockPay(shop.ctx, sid);
    clock.advance(10 * MINUTE);
    const refund = await mockRefund(shop.ctx, sid, { providerRefundId: 're_first', amountMinor: 300 });

    await deliver(shop, refund);
    await drain(shop);
    let detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order).toMatchObject({ status: 'paid', refundedMinor: 300 });
    const paidAt = detail!.order.paidAt;

    clock.advance(MINUTE);
    await deliver(shop, paid);
    await drain(shop);
    detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order).toMatchObject({ status: 'paid', refundedMinor: 300, paidAt });
    expect(detail?.ledger.filter((l) => l.kind === 'refund')).toHaveLength(1);
    expect(detail?.ledger.filter((l) => l.kind === 'sale')).toHaveLength(1);
    const ents = await shop.ctx.db((tx) => tx.select().from(entitlements).where(eq(entitlements.orderId, orderId)));
    const dels = await shop.ctx.db((tx) => tx.select().from(deliveries).where(eq(deliveries.orderId, orderId)));
    expect(ents).toHaveLength(1);
    expect(dels).toHaveLength(1);
  });

  it.each([
    ['amount_mismatch', { amountMinor: 1500 }],
    ['currency_mismatch', { currency: 'EUR' }],
  ])('rejects a payment whose provider %s does not match the order', async (code, patch) => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    await tamperMockSession(shop, sid, patch);
    await deliver(shop, await mockPay(shop.ctx, sid));
    await drain(shop);
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).not.toBe('paid');
    expect(detail?.order.failureReason).toBe(code);
    expect(detail?.entitlement).toBeNull();
    expect(detail?.deliveries).toHaveLength(0);
    expect(detail?.ledger).toHaveLength(0);
    expect(detail?.events[0]?.status).toBe('failed');
    const held = await shop.ctx.db((tx) =>
      tx.select().from(attentionItems).where(and(eq(attentionItems.workspaceId, shop.ctx.workspaceId), eq(attentionItems.code, 'payment_mismatch'))),
    );
    expect(held[0]).toMatchObject({ kind: 'held', status: 'open' });
  });

  it('O3: a declined payment withholds delivery; paying afterwards delivers once', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    await failMockCheckout(orderId, { now: clock.now });
    let detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).toBe('failed');
    expect(detail?.entitlement).toBeNull();
    const [row] = await shop.ctx.db((tx) => tx.select().from(orders).where(eq(orders.id, orderId)));
    const view = await getPublicOrder(row!.publicToken, { now: clock.now });
    expect(view).toMatchObject({ status: 'failed', canDownload: false });
    expect(view?.retryUrl).toContain(`/checkout/mock/${orderId}`);

    const { redirectUrl } = await payMockCheckout(orderId, { email: 'buyer@example.test' }, { now: clock.now });
    expect(redirectUrl).toMatch(/\/order\/[a-z2-7]{32}$/);
    await drain(shop);
    detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order).toMatchObject({ status: 'paid', failureReason: null });
    expect(detail?.deliveries).toHaveLength(1);
  });

  it('O6: refreshing the confirmation page and reconciling again leave one sale and one entitlement', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    // The buyer pays and never returns; no webhook has arrived yet either.
    await mockPay(shop.ctx, sid, { email: 'buyer@example.test' });
    const [order] = await shop.ctx.db((tx) => tx.select().from(orders).where(eq(orders.id, orderId)));
    for (let i = 0; i < 3; i++) {
      const view = await getPublicOrder(order!.publicToken, { refresh: true, now: clock.now });
      expect(view).toMatchObject({ status: 'paid', canDownload: true });
    }
    await reconcileOrder(asSystem(shop.ctx), orderId);
    await drain(shop);
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.ledger.filter((l) => l.kind === 'sale')).toHaveLength(1);
    expect(detail?.deliveries).toHaveLength(1);
    const ents = await shop.ctx.db((tx) => tx.select().from(entitlements).where(eq(entitlements.orderId, orderId)));
    expect(ents).toHaveLength(1);
    expect(await listSimulatedEmails(shop.ctx, { orderId })).toHaveLength(1);
  });

  it('expires an abandoned checkout when the provider closes it', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    clock.advance(70 * MINUTE);
    await drain(shop);
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).toBe('expired');
    // A new submit after an expired intent is a new order.
    const next = await checkout(shop, null);
    expect(next.orderId).not.toBe(orderId);
    expect(next.orderNumber).toBe('MM-002');
  });
});

describe('F3: the buyer declines optional analytics', () => {
  it('still checks out and delivers; no marketing reference is kept and the source stays unknown', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop, 'declined');
    const { orderId } = await checkout(shop, sessionRef);
    let detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order).toMatchObject({ consentState: 'declined', linkId: null, clickId: null, campaignId: null, creativeId: null });

    const { redirectUrl } = await payMockCheckout(orderId, { email: 'buyer@example.test' }, { now: clock.now });
    expect(redirectUrl).toContain('/order/');
    await drain(shop);
    detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).toBe('paid');
    expect(detail?.entitlement?.status).toBe('active');
    expect(detail?.deliveries).toHaveLength(1);
    expect(await listSimulatedEmails(shop.ctx, { orderId })).toHaveLength(1);
    const attribution = await getAttribution(shop.ctx, orderId);
    expect(attribution).toMatchObject({ status: 'unlinked', label: 'unknown', linkId: null });
    expect(['consent_declined', 'no_session']).toContain(attribution?.reasonCode);
    // Unlinked orders stay in the totals.
    expect(detail?.source.status).toBe('unlinked');
  });
});

describe('checkout', () => {
  it('resolves the price on the server and refuses a suppressed price or an unapproved or held offer', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const setOffer = (values: Partial<typeof offerVersions.$inferInsert>) =>
      shop.ctx.db((tx) => tx.update(offerVersions).set(values).where(eq(offerVersions.id, shop.offerId)));

    await setOffer({ priceCopySuppressed: true });
    await expect(checkout(shop, null)).rejects.toMatchObject({ code: 'price_suppressed' });
    await setOffer({ priceCopySuppressed: false, status: 'on_hold' });
    await expect(checkout(shop, null)).rejects.toMatchObject({ code: 'held' });
    await setOffer({ status: 'in_review' });
    await expect(checkout(shop, null)).rejects.toMatchObject({ code: 'not_approved' });
    await setOffer({ status: 'approved', priceMinor: 1500 });

    // A paused workspace still sells (essential work, W3).
    await pauseWorkspace(shop.ctx, 'Owner on holiday');
    const started = await checkout(shop, null);
    const detail = await getOrder(shop.ctx, started.orderId);
    expect(detail?.order).toMatchObject({ amountMinor: 1500, currency: 'USD', status: 'awaiting_payment' });
    await expect(checkout(shop, 'not-a-ref')).resolves.toMatchObject({ orderNumber: 'MM-002' });
  });
});

describe('owner actions', () => {
  it('refunds through the provider (owner only, once per request) and reissues without a second sale', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    await payMockCheckout(orderId, { email: 'buyer@example.test' }, { now: clock.now });
    await drain(shop);

    await expect(refundOrder(asRole(shop.ctx, 'editor'), orderId, { amountMinor: 300, requestKey: 'req-000001' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(refundOrder(shop.ctx, orderId, { amountMinor: 5000, requestKey: 'req-000001' })).rejects.toMatchObject({ code: 'invalid' });
    const first = await refundOrder(shop.ctx, orderId, { amountMinor: 300, requestKey: 'req-000001' });
    const again = await refundOrder(shop.ctx, orderId, { amountMinor: 300, requestKey: 'req-000001' }).catch((e: unknown) => e);
    expect(first).toMatchObject({ status: 'paid', refundedMinor: 300 });
    // The same request key is the same refund at the provider: still $3 refunded in total.
    expect(again).toBeTruthy();
    await drain(shop);
    const refundRows = await shop.ctx.db((tx) => tx.select().from(refunds).where(eq(refunds.orderId, orderId)));
    expect(refundRows).toHaveLength(1);
    const full = await refundOrder(shop.ctx, orderId, { amountMinor: 900, requestKey: 'req-000002' });
    expect(full.refundedMinor).toBe(1200);

    const reissued = await reissueDelivery(asRole(shop.ctx, 'editor'), orderId);
    expect(reissued).toMatchObject({ kind: 'reissue', channel: 'owner_reissue' });
    await drain(shop);
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.deliveries.map((d) => d.kind)).toEqual(['initial', 'reissue']);
    expect(detail?.ledger.filter((l) => l.kind === 'sale')).toHaveLength(1);
    expect(await listSimulatedEmails(shop.ctx, { orderId })).toHaveLength(2);
    await expect(reissueDelivery(asRole(shop.ctx, 'viewer'), orderId)).rejects.toMatchObject({ code: 'forbidden' });
  });
});
