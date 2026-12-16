import { afterEach, describe, expect, it } from 'vitest';
import { ConflictError, ValidationError } from '@/lib/errors';
import { listActivity } from '@/server/core';
import {
  MOCK_SIGNATURE_HEADER,
  PaymentProviderError,
  describePaymentsConnection,
  getPaymentProvider,
  mockDispute,
  mockExpire,
  mockFail,
  mockPay,
  mockRefund,
  summarizeRefunds,
  verifyMockPaymentEvent,
  type CheckoutInput,
  type PaymentWebhookError,
} from '@/server/providers/payments';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asPublic, createTestWorkspace, fixedClock } from '../helpers/factories';

// Runs on embedded Postgres, and on the real server when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
});

function checkout(orderId: string, over: Partial<CheckoutInput> = {}, now = new Date('2026-12-01T17:00:00.000Z')): CheckoutInput {
  return {
    orderId,
    orderNumber: 'MM-001',
    amountMinor: 1200,
    currency: 'usd',
    productName: 'Monday Map (PDF)',
    successUrl: 'https://studio.example.test/order/tok_1',
    cancelUrl: 'https://studio.example.test/p/monday-map',
    expiresAt: new Date(now.getTime() + 60 * 60_000),
    idempotencyKey: `checkout:${orderId}:v1`,
    metadata: { link_id: 'lnk_1' },
    ...over,
  };
}

async function setup() {
  const clock = fixedClock();
  const ws = await createTestWorkspace({ now: clock.now });
  const provider = await getPaymentProvider(ws.ctx);
  return { clock, ...ws, provider };
}

describe('mock payment provider', () => {
  it('is selected with no key, opens a checkout under /checkout/mock and is idempotent per key', async () => {
    const { ctx, provider } = await setup();
    expect(provider).toMatchObject({ id: 'mock', isTest: true });
    const first = await provider.createCheckout(checkout('ord_1'));
    expect(first.url).toBe('https://studio.example.test/checkout/mock/ord_1');
    expect(first.providerSessionId).toMatch(/^mcs_test_/);
    const again = await provider.createCheckout(checkout('ord_1'));
    expect(again).toEqual(first);
    await expect(provider.createCheckout(checkout('ord_1', { amountMinor: 1500 }))).rejects.toBeInstanceOf(PaymentProviderError);
    expect(await provider.fetchState({ sessionId: first.providerSessionId })).toMatchObject({ status: 'open', amountMinor: 1200, currency: 'USD', feeMinor: null, livemode: false });
    const trail = await listActivity(ctx, { orderId: 'ord_1' });
    expect(trail.map((a) => a.action)).toEqual(['mock_checkout.opened']);
  });

  it('pay → duplicate delivery → refund twice with one id: one payment, one refund (T1 shape)', async () => {
    const { ctx, provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_t1'));

    const paid = await mockPay(ctx, sid, { email: 'buyer@example.test' });
    const duplicate = await mockPay(ctx, sid);
    expect(duplicate).toEqual(paid);
    expect(paid.headers[MOCK_SIGNATURE_HEADER]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

    const first = await provider.verifyWebhook(paid.rawBody, paid.headers);
    const second = await provider.verifyWebhook(duplicate.rawBody, new Headers(duplicate.headers));
    expect(first.providerEventId).toBe(second.providerEventId);
    expect(first).toMatchObject({ provider: 'mock', type: 'checkout.session.completed', livemode: false, refs: { sessionId: sid, orderId: 'ord_t1' } });
    expect((first.payload as { workspace_id: string }).workspace_id).toBe(ctx.workspaceId);

    const state = await provider.fetchState({ sessionId: sid });
    // Fee defaults to the workspace's assumed fee per order.
    expect(state).toMatchObject({ status: 'paid', amountMinor: 1200, feeMinor: 65, netMinor: 1135, customerEmail: 'buyer@example.test' });
    expect(state.paidAt).toEqual(ctx.now());
    expect(await provider.fetchState({ paymentIntentId: state.paymentIntentId! })).toEqual(state);

    const r1 = await mockRefund(ctx, sid, { providerRefundId: 're_mm001', amountMinor: 300 });
    const r2 = await mockRefund(ctx, sid, { providerRefundId: 're_mm001', amountMinor: 300 });
    expect(r2).toEqual(r1);
    const refundEvent = await provider.verifyWebhook(r1.rawBody, r1.headers);
    expect(refundEvent.refs).toMatchObject({ refundId: 're_mm001', sessionId: sid });

    const after = await provider.fetchState({ sessionId: sid });
    expect(after.refunds).toHaveLength(1);
    expect(summarizeRefunds(after)).toEqual({ succeededMinor: 300, pendingMinor: 0, fullyRefunded: false });
    expect(after.amountMinor - summarizeRefunds(after).succeededMinor).toBe(900);

    await expect(mockRefund(ctx, sid, { providerRefundId: 're_mm001', amountMinor: 400 })).rejects.toThrow(/different amount/);
    await expect(mockRefund(ctx, sid, { providerRefundId: 're_big', amountMinor: 1000 })).rejects.toThrow(/exceed/);

    const trail = await listActivity(ctx, { orderId: 'ord_t1' });
    expect(trail.map((a) => a.action).sort()).toEqual(['mock_checkout.opened', 'mock_payment.paid', 'mock_payment.refunded']);
  });

  it('a payment re-read after a refund keeps the refund (refund event processed first)', async () => {
    const { ctx, provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_ooo'));
    const paid = await mockPay(ctx, sid, { feeMinor: 50 });
    const refund = await mockRefund(ctx, sid, { providerRefundId: 're_full', amountMinor: 1200 });
    // Commerce receives the refund event, then the paid event; both trigger the same read.
    const refundFirst = await provider.verifyWebhook(refund.rawBody, refund.headers);
    const stateAfterRefund = await provider.fetchState({ sessionId: refundFirst.refs.sessionId });
    const paidLater = await provider.verifyWebhook(paid.rawBody, paid.headers);
    const stateAfterPaid = await provider.fetchState({ sessionId: paidLater.refs.sessionId });
    expect(stateAfterPaid).toEqual(stateAfterRefund);
    expect(summarizeRefunds(stateAfterPaid)).toEqual({ succeededMinor: 1200, pendingMinor: 0, fullyRefunded: true });
    expect(stateAfterPaid.feeMinor).toBe(50);
  });

  it('decline, retry, expiry and disputes', async () => {
    const { ctx, clock, provider } = await setup();
    const { providerSessionId: a } = await provider.createCheckout(checkout('ord_a', {}, clock.now()));
    const declined = await mockFail(ctx, a);
    expect(await mockFail(ctx, a)).toEqual(declined);
    expect((await provider.verifyWebhook(declined.rawBody, declined.headers)).type).toBe('payment_intent.payment_failed');
    expect((await provider.fetchState({ sessionId: a })).status).toBe('failed');
    await mockPay(ctx, a);
    expect((await provider.fetchState({ sessionId: a })).status).toBe('paid');
    await expect(mockFail(ctx, a)).rejects.toThrow(/already succeeded/);
    await expect(mockExpire(ctx, a)).rejects.toThrow(/cannot expire/);

    const opened = await mockDispute(ctx, a, { providerDisputeId: 'du_1', reason: 'fraudulent' });
    expect(await mockDispute(ctx, a, { providerDisputeId: 'du_1' })).toEqual(opened);
    await expect(mockRefund(ctx, a, { providerRefundId: 're_x', amountMinor: 100 })).rejects.toThrow(/open dispute/);
    const closed = await mockDispute(ctx, a, { providerDisputeId: 'du_1', status: 'lost' });
    expect(closed.type).toBe('charge.dispute.closed');
    expect((await provider.fetchState({ sessionId: a })).disputes).toEqual([
      { providerDisputeId: 'du_1', amountMinor: 1200, status: 'lost', reason: 'fraudulent', createdAt: clock.now() },
    ]);

    const { providerSessionId: b } = await provider.createCheckout(checkout('ord_b', {}, clock.now()));
    const expired = await mockExpire(ctx, b);
    expect(expired.type).toBe('checkout.session.expired');
    expect((await provider.fetchState({ sessionId: b })).status).toBe('expired');
    await expect(mockPay(ctx, b)).rejects.toThrow(/expired/);

    // Expiry by the clock alone, deterministic given ctx.now().
    const { providerSessionId: c } = await provider.createCheckout(checkout('ord_c', {}, clock.now()));
    clock.advance(61 * 60_000);
    expect((await provider.fetchState({ sessionId: c })).status).toBe('expired');
  });

  it('rejects tampered or unsigned mock events', async () => {
    const { ctx, provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_sig'));
    const paid = await mockPay(ctx, sid);
    await expect(provider.verifyWebhook(paid.rawBody.replace('"livemode":false', '"livemode":false '), paid.headers)).rejects.toMatchObject({ reason: 'bad_signature' });
    expect(() => verifyMockPaymentEvent(paid.rawBody, {})).toThrow(expect.objectContaining({ reason: 'missing_signature' }));
  });

  it('a visitor may pay on the mock page but cannot refund', async () => {
    const { ctx, provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_pub'));
    await mockPay(asPublic(ctx), sid);
    await expect(mockRefund(asPublic(ctx), sid, { providerRefundId: 're_p', amountMinor: 100 })).rejects.toThrow(/Anonymous/);
  });

  it('state survives a fresh provider instance (durable, not in memory)', async () => {
    const { ctx, provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_dur'));
    await mockPay(ctx, sid);
    const fresh = await getPaymentProvider(ctx);
    expect((await fresh.fetchState({ sessionId: sid })).status).toBe('paid');
  });

  it('another workspace cannot see the session', async () => {
    const { provider } = await setup();
    const { providerSessionId: sid } = await provider.createCheckout(checkout('ord_iso'));
    const other = await createTestWorkspace({ name: 'Other' });
    await expect((await getPaymentProvider(other.ctx)).fetchState({ sessionId: sid })).rejects.toMatchObject({ reason: 'not_found' });
    await expect(mockPay(other.ctx, sid)).rejects.toThrow(/not found/);
  });
});

describe('mock payment provider: workspace isolation and id scoping (review PAY-1, PAY-2, PAY-3)', () => {
  it('an event signed for one workspace verifies only there: the ctx-bound provider and the key derivation both refuse it', async () => {
    const clock = fixedClock();
    const a = await createTestWorkspace({ name: 'A', now: clock.now });
    const b = await createTestWorkspace({ name: 'B', now: clock.now });
    const providerA = await getPaymentProvider(a.ctx);
    const providerB = await getPaymentProvider(b.ctx);
    const sb = await providerB.createCheckout(checkout('ord_b'));
    const paid = await mockPay(b.ctx, sb.providerSessionId);
    await expect(providerB.verifyWebhook(paid.rawBody, paid.headers)).resolves.toMatchObject({ refs: { sessionId: sb.providerSessionId } });
    await expect(providerA.verifyWebhook(paid.rawBody, paid.headers)).rejects.toMatchObject({ reason: 'wrong_workspace' });
    expect(() => verifyMockPaymentEvent(paid.rawBody, paid.headers, { expectWorkspaceId: a.ctx.workspaceId })).toThrow(
      expect.objectContaining({ reason: 'wrong_workspace' }),
    );
    // Rewriting the signed workspace id to A breaks the signature: the key is per workspace.
    const forged = paid.rawBody.replace(b.ctx.workspaceId, a.ctx.workspaceId);
    expect(forged).not.toBe(paid.rawBody);
    let caught: PaymentWebhookError | null = null;
    try {
      verifyMockPaymentEvent(forged, paid.headers);
    } catch (error) {
      caught = error as PaymentWebhookError;
    }
    expect(caught?.reason).toBe('bad_signature');
    // Without an expectation, the route may trust the signed workspace id.
    expect(verifyMockPaymentEvent(paid.rawBody, paid.headers).payload.workspace_id).toBe(b.ctx.workspaceId);
  });

  it('refund and dispute ids are unique per workspace; event ids differ across workspaces for the same caller id', async () => {
    const clock = fixedClock();
    const a = await createTestWorkspace({ name: 'A', now: clock.now });
    const b = await createTestWorkspace({ name: 'B', now: clock.now });
    const pa = await getPaymentProvider(a.ctx);
    const pb = await getPaymentProvider(b.ctx);
    const sa1 = await pa.createCheckout(checkout('ord_1'));
    const sa2 = await pa.createCheckout(checkout('ord_2'));
    const sb = await pb.createCheckout(checkout('ord_1'));
    for (const [ctx, sid] of [[a.ctx, sa1], [a.ctx, sa2], [b.ctx, sb]] as const) await mockPay(ctx, sid.providerSessionId);

    const ra = await mockRefund(a.ctx, sa1.providerSessionId, { providerRefundId: 'rf_1', amountMinor: 200 });
    await expect(mockRefund(a.ctx, sa2.providerSessionId, { providerRefundId: 'rf_1', amountMinor: 200 })).rejects.toBeInstanceOf(ConflictError);
    expect((await pa.fetchState({ sessionId: sa2.providerSessionId })).refunds).toEqual([]);
    // Same id in another workspace: allowed, and its event id is distinct (no false dedupe).
    const rb = await mockRefund(b.ctx, sb.providerSessionId, { providerRefundId: 'rf_1', amountMinor: 200 });
    expect(rb.providerEventId).not.toBe(ra.providerEventId);

    const da = await mockDispute(a.ctx, sa1.providerSessionId, { providerDisputeId: 'dp_1', amountMinor: 100 });
    await expect(mockDispute(a.ctx, sa2.providerSessionId, { providerDisputeId: 'dp_1' })).rejects.toBeInstanceOf(ConflictError);
    const db = await mockDispute(b.ctx, sb.providerSessionId, { providerDisputeId: 'dp_1', amountMinor: 100 });
    expect(db.providerEventId).not.toBe(da.providerEventId);
  });

  it('a refused refund leaves no claim behind (the claim rolls back with the transaction)', async () => {
    const { ctx, provider } = await setup();
    const unpaid = await provider.createCheckout(checkout('ord_unpaid'));
    const paid = await provider.createCheckout(checkout('ord_paid'));
    await mockPay(ctx, paid.providerSessionId);
    await expect(mockRefund(ctx, unpaid.providerSessionId, { providerRefundId: 'rf_x', amountMinor: 100 })).rejects.toBeInstanceOf(ConflictError);
    const ok = await mockRefund(ctx, paid.providerSessionId, { providerRefundId: 'rf_x', amountMinor: 100 });
    expect((await provider.verifyWebhook(ok.rawBody, ok.headers)).refs.sessionId).toBe(paid.providerSessionId);
  });

  it('the default fee is capped at the amount; an explicit fee above the amount is still refused', async () => {
    const { ctx, provider } = await setup();
    const cheap = await provider.createCheckout(checkout('ord_cheap', { amountMinor: 50 }));
    await mockPay(ctx, cheap.providerSessionId);
    expect(await provider.fetchState({ sessionId: cheap.providerSessionId })).toMatchObject({ status: 'paid', feeMinor: 50, netMinor: 0 });
    const other = await provider.createCheckout(checkout('ord_other', { amountMinor: 50 }));
    await expect(mockPay(ctx, other.providerSessionId, { feeMinor: 51 })).rejects.toBeInstanceOf(ValidationError);
    const normal = await provider.createCheckout(checkout('ord_normal'));
    await mockPay(ctx, normal.providerSessionId);
    expect((await provider.fetchState({ sessionId: normal.providerSessionId })).feeMinor).toBe(ctx.workspace.settings.assumedFeeMinorPerOrder);
  });
});

describe('payment provider selection and connection status', () => {
  it('simulated without a key', async () => {
    const { ctx } = await createTestWorkspace();
    expect(await describePaymentsConnection(ctx)).toMatchObject({ key: 'payments', mode: 'simulated', source: 'none' });
  });

  it('Stripe test key → test; live key → live; secrets are masked; demo stays simulated', async () => {
    const { ctx } = await createTestWorkspace();
    process.env.STRIPE_SECRET_KEY = 'sk_test_51unitTESTkey0000abcd';
    expect((await getPaymentProvider(ctx)).id).toBe('stripe');
    const test = await describePaymentsConnection(ctx);
    expect(test).toMatchObject({ mode: 'test', source: 'environment', masked: 'sk_test_…abcd' });
    expect(test.detail).toMatch(/webhook signing secret is missing/);
    expect(JSON.stringify(test)).not.toContain('51unitTESTkey');

    process.env.STRIPE_SECRET_KEY = 'sk_live_51unitLIVEkey0000wxyz';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_unit_live_secret';
    expect(await describePaymentsConnection(ctx)).toMatchObject({ mode: 'live', masked: 'sk_live_…wxyz', action: undefined });
    expect((await getPaymentProvider(ctx)).isTest).toBe(false);

    const demo = await createTestWorkspace({ name: 'Demo', isDemo: true });
    expect((await getPaymentProvider(demo.ctx)).id).toBe('mock');
    expect(await describePaymentsConnection(demo.ctx)).toMatchObject({ mode: 'simulated' });
  });

  it('a publishable key is reported as an error and the mock stays in use', async () => {
    const { ctx } = await createTestWorkspace();
    process.env.STRIPE_SECRET_KEY = 'pk_test_wrongkind1234';
    expect(await describePaymentsConnection(ctx)).toMatchObject({ mode: 'error' });
    expect((await getPaymentProvider(ctx)).id).toBe('mock');
  });
});
