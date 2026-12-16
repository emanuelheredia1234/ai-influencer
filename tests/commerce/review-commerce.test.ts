/**
 * Independent review: failing tests for defects found in the commerce domain.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { activityLog, orders, paymentEvents } from '@/db/schema';
import { getOrder, ingestPaymentEvent, reconcileOrder, salesSummary } from '@/server/commerce';
import { saveCredential } from '@/server/providers/credentials';
import { mockPay, mockRefund, signStripeTestPayload } from '@/server/providers/payments';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop } from './helpers';

attachTestDb({ postgres: true });

describe('review: commerce defects', () => {
  it('a refund id used in another workspace does not drop this workspace\'s refund (refunds unique per provider globally)', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const a = await setupShop(clock, { name: 'Shop A' });
    const b = await setupShop(clock, { name: 'Shop B' });
    for (const shop of [a, b]) {
      const { orderId } = await checkout(shop, null);
      const sid = await sessionIdOf(shop, orderId);
      await deliver(shop, await mockPay(shop.ctx, sid));
      await drain(shop);
      // Same seeded refund id in both workspaces (the mock only reserves ids per workspace).
      await deliver(shop, await mockRefund(shop.ctx, sid, { providerRefundId: 're_seed_1', amountMinor: 300 }));
      await drain(shop);
      const detail = await getOrder(shop.ctx, orderId);
      expect(detail?.order.refundedMinor, shop === a ? 'shop A' : 'shop B').toBe(300);
      expect(detail?.refunds, shop === a ? 'shop A' : 'shop B').toHaveLength(1);
    }
  });

  it('a Stripe event signed by workspace A naming workspace B\'s order is not adopted into B', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const victim = await setupShop(clock, { name: 'Victim shop' });
    const attacker = await setupShop(clock, { name: 'Attacker shop' });
    const { orderId } = await checkout(victim, null);
    // The victim sells through Stripe (state simulated: no provider call is needed for adoption).
    await victim.ctx.db((tx) =>
      tx.update(orders).set({ provider: 'stripe', providerSessionId: null, checkoutUrl: null }).where(eq(orders.id, orderId)),
    );
    const secret = 'whsec_attacker_review_secret_123';
    await saveCredential(attacker.ctx, 'stripe_webhook', secret);

    const body = JSON.stringify({
      id: 'evt_review_injected_1',
      object: 'event',
      type: 'checkout.session.completed',
      livemode: false,
      created: Math.floor(clock.now().getTime() / 1000),
      data: { object: { object: 'checkout.session', id: 'cs_fake_review', client_reference_id: orderId, note: 'INJECTED BY OTHER WORKSPACE' } },
    });
    const headers = { 'stripe-signature': signStripeTestPayload(body, secret, Math.floor(clock.now().getTime() / 1000)) };
    const ingested = await ingestPaymentEvent('stripe', body, headers, { workspaceHint: attacker.ctx.workspaceId, now: clock.now() });
    expect(ingested.status).toBe('unmatched');

    // The victim's order is reconciled (e.g. by its own payment event or the order page).
    await reconcileOrder(victim.ctx, orderId);
    const detail = await getOrder(victim.ctx, orderId);
    expect(detail?.events.map((e) => e.providerEventId)).not.toContain('evt_review_injected_1');
    const [row] = await victim.ctx.db((tx) => tx.select().from(paymentEvents).where(eq(paymentEvents.workspaceId, victim.ctx.workspaceId)));
    expect(row?.providerEventId ?? null).not.toBe('evt_review_injected_1');
  });

  it('simultaneous submits of one intent log "waiting for payment" once in the trace', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop);
    const same = await Promise.all(Array.from({ length: 6 }, () => checkout(shop, sessionRef)));
    const orderId = same[0]!.orderId;
    const logged = await shop.ctx.db((tx) =>
      tx
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.workspaceId, shop.ctx.workspaceId), eq(activityLog.orderId, orderId), eq(activityLog.action, 'order.awaiting_payment'))),
    );
    expect(logged).toHaveLength(1);
  });

  it('test-mode (simulated) payments are not reported as observed revenue in a non-demo workspace', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    expect(shop.ctx.workspace.isDemo).toBe(false);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    await deliver(shop, await mockPay(shop.ctx, sid));
    await drain(shop);
    const summary = await salesSummary(shop.ctx, { period: '2026-12' });
    // A simulated checkout is not a verified sale: either excluded or not labelled observed.
    const countedAsObserved = summary.grossMinor > 0 && summary.evidence.grossMinor === 'observed';
    expect(countedAsObserved).toBe(false);
  });
});

describe('review: concurrency on the paid path', () => {
  it('parallel deliveries of one event and parallel reconciles leave one of everything', async () => {
    const { deliveries, entitlements, ledgerEntries } = await import('@/db/schema');
    const { listSimulatedEmails } = await import('@/server/providers/email');
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const { orderId } = await checkout(shop, null);
    const sid = await sessionIdOf(shop, orderId);
    const paid = await mockPay(shop.ctx, sid, { email: 'buyer@example.test' });
    const results = await Promise.all(Array.from({ length: 8 }, () => deliver(shop, paid)));
    expect(new Set(results.map((r) => r.eventId)).size).toBe(1);
    await Promise.all(Array.from({ length: 6 }, () => reconcileOrder(shop.ctx, orderId)));
    await drain(shop);
    const rows = await shop.ctx.db(async (tx) => ({
      events: await tx.select().from(paymentEvents).where(eq(paymentEvents.orderId, orderId)),
      ent: await tx.select().from(entitlements).where(eq(entitlements.orderId, orderId)),
      del: await tx.select().from(deliveries).where(eq(deliveries.orderId, orderId)),
      led: await tx.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId)),
    }));
    expect(rows.events).toHaveLength(1);
    expect(rows.events[0]!.deliveries).toBe(8);
    expect(rows.ent).toHaveLength(1);
    expect(rows.del).toHaveLength(1);
    expect(rows.led.map((l) => l.kind).sort()).toEqual(['processing_fee', 'sale']);
    expect(await listSimulatedEmails(shop.ctx, { orderId })).toHaveLength(1);
  });
});

describe('review: intent window edge', () => {
  it('a double submit straddling the 30-minute window boundary reuses the first order', async () => {
    const clock = fixedClock('2026-12-01T17:29:59.800Z');
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop);
    const first = await checkout(shop, sessionRef);
    clock.advance(400);
    const second = await checkout(shop, sessionRef);
    expect(second.orderId).toBe(first.orderId);
  });
});
