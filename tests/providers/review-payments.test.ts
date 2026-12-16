import { describe, expect, it } from 'vitest';
import { ConflictError } from '@/lib/errors';
import {
  deriveState,
  getPaymentProvider,
  mockPay,
  mockRefund,
  type CheckoutInput,
  type PaymentFacts,
} from '@/server/providers/payments';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

attachTestDb({ postgres: true });

function checkout(orderId: string, over: Partial<CheckoutInput> = {}, now = new Date('2026-12-01T17:00:00.000Z')): CheckoutInput {
  return {
    orderId,
    orderNumber: `NO-${orderId}`,
    amountMinor: 1200,
    currency: 'usd',
    productName: 'Monday Map (PDF)',
    successUrl: 'https://studio.example.test/order/tok_1',
    cancelUrl: 'https://studio.example.test/p/monday-map',
    expiresAt: new Date(now.getTime() + 60 * 60_000),
    idempotencyKey: `checkout:${orderId}:v1`,
    metadata: {},
    ...over,
  };
}

describe('review: mock payments', () => {
  it('a mock provider bound to workspace A rejects a signed event that belongs to workspace B', async () => {
    const clock = fixedClock();
    const a = await createTestWorkspace({ name: 'Workspace A', now: clock.now });
    const b = await createTestWorkspace({ name: 'Workspace B', now: clock.now });
    const providerB = await getPaymentProvider(b.ctx);
    const sessionB = await providerB.createCheckout(checkout('ord_b'));
    const paidInB = await mockPay(b.ctx, sessionB.providerSessionId);

    const providerA = await getPaymentProvider(a.ctx);
    expect(providerA.id).toBe('mock');
    // Workspace B's "paid" event must not verify through workspace A's provider.
    await expect(providerA.verifyWebhook(paidInB.rawBody, paidInB.headers)).rejects.toThrow();
  });

  it('a refund id reused on a second order returns an event for that second order', async () => {
    const clock = fixedClock();
    const ws = await createTestWorkspace({ now: clock.now });
    const provider = await getPaymentProvider(ws.ctx);
    const s1 = await provider.createCheckout(checkout('ord_1'));
    const s2 = await provider.createCheckout(checkout('ord_2'));
    await mockPay(ws.ctx, s1.providerSessionId);
    await mockPay(ws.ctx, s2.providerSessionId);

    await mockRefund(ws.ctx, s1.providerSessionId, { providerRefundId: 'refund_1', amountMinor: 200 });
    // Either refuse the reuse, or return an event about order 2. Returning order 1's event is wrong.
    // (The builder chose refusal: provider refund ids are unique, as the refunds table's unique
    // index on (provider, provider_refund_id) assumes.)
    let second: Awaited<ReturnType<typeof mockRefund>> | null = null;
    try {
      second = await mockRefund(ws.ctx, s2.providerSessionId, { providerRefundId: 'refund_1', amountMinor: 500 });
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictError);
      // Refused: order 2 must carry no refund at all.
      expect((await provider.fetchState({ sessionId: s2.providerSessionId })).refunds).toEqual([]);
    }
    if (second) {
      const verified = await provider.verifyWebhook(second.rawBody, second.headers);
      expect(verified.refs.sessionId).toBe(s2.providerSessionId);
      expect((verified.payload as { data: { object: { amount: number } } }).data.object.amount).toBe(500);
    }
  });

  it('a buyer can pay a cheap order with the default assumed fee', async () => {
    const clock = fixedClock();
    const ws = await createTestWorkspace({ now: clock.now });
    const provider = await getPaymentProvider(ws.ctx);
    // 50 minor units is Stripe's USD minimum; the default assumed fee is 65.
    const s = await provider.createCheckout(checkout('ord_cheap', { amountMinor: 50 }));
    await expect(mockPay(ws.ctx, s.providerSessionId)).resolves.toMatchObject({ type: 'checkout.session.completed' });
  });
});

describe('review: deriveState order independence', () => {
  it('gives the same dispute status whatever order the facts arrive in', () => {
    const at = new Date('2026-12-01T17:00:00Z');
    const base: PaymentFacts = {
      currency: 'usd',
      livemode: false,
      intent: { id: 'pi_1', status: 'succeeded', amountMinor: 1200, currency: 'usd', hasPaymentError: false },
      refunds: [],
      disputes: [],
    };
    const open = { id: 'dp_1', amountMinor: 1200, status: 'needs_response', createdAt: at };
    const review = { id: 'dp_1', amountMinor: 1200, status: 'under_review', createdAt: at };
    const one = deriveState({ ...base, disputes: [open, review] });
    const two = deriveState({ ...base, disputes: [review, open] });
    expect(one.disputes).toEqual(two.disputes);
  });
});
