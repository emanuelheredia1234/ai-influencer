import { describe, expect, it } from 'vitest';
import {
  PaymentProviderError,
  PaymentWebhookError,
  createStripeProvider,
  signStripeTestPayload,
  verifyStripeEvent,
  type CheckoutInput,
} from '@/server/providers/payments';

const NOW = new Date('2026-12-01T17:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const WHSEC = 'whsec_test_unit_0123456789abcdef';
const KEY = 'sk_test_unit_not_a_real_key';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  form: Record<string, string>;
}

/** A fetch that records each request and answers from a queue. No network. */
function stubFetch(responses: { status?: number; body: unknown }[]) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const raw = typeof init?.body === 'string' ? init.body : '';
    calls.push({ method: init?.method ?? 'GET', url: decodeURIComponent(String(input)), headers, form: Object.fromEntries(new URLSearchParams(raw)) });
    const next = queue.shift();
    if (!next) throw new Error('no stubbed response left');
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { 'content-type': 'application/json', 'request-id': 'req_stub' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const input: CheckoutInput = {
  orderId: 'ord_abc',
  orderNumber: 'MM-001',
  amountMinor: 1200,
  currency: 'USD',
  productName: 'Monday Map (PDF)',
  successUrl: 'https://studio.example.test/order/tok_1',
  cancelUrl: 'https://studio.example.test/p/monday-map?cancelled=1',
  expiresAt: new Date(NOW.getTime() + 60 * 60_000),
  idempotencyKey: 'checkout:ord_abc:v1',
  metadata: { campaign_id: 'cmp_1', link_id: 'lnk_1' },
};

const sessionBody = { id: 'cs_test_1', object: 'checkout.session', url: 'https://checkout.stripe.com/c/pay/cs_test_1', expires_at: NOW_S + 3600, livemode: false };

describe('Stripe checkout', () => {
  it('sends hosted Checkout in payment mode with inline price data, metadata twice and the pinned version', async () => {
    const { fetchImpl, calls } = stubFetch([{ body: sessionBody }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    expect(provider).toMatchObject({ id: 'stripe', isTest: true });

    const session = await provider.createCheckout(input);
    expect(session).toEqual({ providerSessionId: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1', expiresAt: new Date((NOW_S + 3600) * 1000) });

    const c = calls[0]!;
    expect(c.method).toBe('POST');
    expect(c.url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(c.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(c.headers['stripe-version']).toBe('2026-11-18.endive');
    expect(c.headers['idempotency-key']).toBe('checkout:ord_abc:v1');
    expect(c.form).toEqual({
      mode: 'payment',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': '1200',
      'line_items[0][price_data][product_data][name]': 'Monday Map (PDF)',
      client_reference_id: 'ord_abc',
      'metadata[campaign_id]': 'cmp_1',
      'metadata[link_id]': 'lnk_1',
      'metadata[order_id]': 'ord_abc',
      'metadata[order_number]': 'MM-001',
      'payment_intent_data[metadata][campaign_id]': 'cmp_1',
      'payment_intent_data[metadata][link_id]': 'lnk_1',
      'payment_intent_data[metadata][order_id]': 'ord_abc',
      'payment_intent_data[metadata][order_number]': 'MM-001',
      success_url: 'https://studio.example.test/order/tok_1?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://studio.example.test/p/monday-map?cancelled=1',
      customer_creation: 'if_required',
      expires_at: String(NOW_S + 3600),
    });
  });

  it('a retry for the same order sends the same key and identical parameters', async () => {
    const { fetchImpl, calls } = stubFetch([{ body: sessionBody }, { body: sessionBody }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    await provider.createCheckout(input);
    await provider.createCheckout(input);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers['idempotency-key']).toBe(calls[0]!.headers['idempotency-key']);
    expect(calls[1]!.form).toEqual(calls[0]!.form);
  });

  it('keeps a success URL that already has the placeholder', async () => {
    const { fetchImpl, calls } = stubFetch([{ body: sessionBody }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    await provider.createCheckout({ ...input, successUrl: 'https://studio.example.test/done?s={CHECKOUT_SESSION_ID}#top' });
    expect(calls[0]!.form.success_url).toBe('https://studio.example.test/done?s={CHECKOUT_SESSION_ID}#top');
  });

  it('maps a reused key with different parameters to idempotency_conflict', async () => {
    const { fetchImpl } = stubFetch([{ status: 400, body: { error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters' } } }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    const err = await provider.createCheckout({ ...input, amountMinor: 1500 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentProviderError);
    expect(err).toMatchObject({ reason: 'idempotency_conflict', providerRequestId: 'req_stub' });
  });

  it('maps an invalid request and refuses bad input before any call', async () => {
    const { fetchImpl, calls } = stubFetch([{ status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_invalid_integer', param: 'expires_at', message: 'bad' } } }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    await expect(provider.createCheckout(input)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(provider.createCheckout({ ...input, amountMinor: 12.5 })).rejects.toThrow(/whole number/);
    await expect(provider.createCheckout({ ...input, expiresAt: new Date(NOW.getTime() - 1) })).rejects.toThrow(/future/);
    expect(calls).toHaveLength(1);
  });

  it('isTest comes from the key prefix', () => {
    expect(createStripeProvider({ secretKey: 'sk_live_x1234567', webhookSecrets: [], now: () => NOW }).isTest).toBe(false);
    expect(createStripeProvider({ secretKey: 'rk_test_x1234567', webhookSecrets: [], now: () => NOW }).isTest).toBe(true);
    expect(() => createStripeProvider({ secretKey: 'pk_test_x1234567', webhookSecrets: [], now: () => NOW })).toThrow();
  });
});

function event(id: string, type: string, object: Record<string, unknown>, livemode = false) {
  return { id, object: 'event', api_version: '2026-11-18.endive', created: NOW_S - 5, livemode, pending_webhooks: 1, request: { id: null, idempotency_key: null }, type, data: { object } };
}

const completed = event('evt_1', 'checkout.session.completed', {
  id: 'cs_test_1',
  object: 'checkout.session',
  client_reference_id: 'ord_abc',
  payment_intent: 'pi_1',
  payment_status: 'paid',
  status: 'complete',
  metadata: { order_id: 'ord_abc' },
  livemode: false,
});

describe('Stripe webhooks', () => {
  const opts = { secrets: [WHSEC], expectLivemode: false, nowMs: NOW.getTime() };

  it('verifies the raw body and extracts refs', () => {
    const payload = JSON.stringify(completed, null, 2);
    const verified = verifyStripeEvent(payload, { 'Stripe-Signature': signStripeTestPayload(payload, WHSEC, NOW_S) }, opts);
    expect(verified).toMatchObject({
      provider: 'stripe',
      providerEventId: 'evt_1',
      type: 'checkout.session.completed',
      livemode: false,
      createdAt: new Date((NOW_S - 5) * 1000),
      refs: { sessionId: 'cs_test_1', paymentIntentId: 'pi_1', orderId: 'ord_abc' },
    });
  });

  it('a duplicate delivery is re-signed with a new timestamp and keeps its event id', () => {
    const payload = JSON.stringify(completed);
    const first = verifyStripeEvent(payload, new Headers({ 'stripe-signature': signStripeTestPayload(payload, WHSEC, NOW_S - 60) }), opts);
    const second = verifyStripeEvent(payload, new Headers({ 'stripe-signature': signStripeTestPayload(payload, WHSEC, NOW_S) }), opts);
    expect(first.providerEventId).toBe(second.providerEventId);
  });

  it('rejects a wrong secret, a tampered body, a re-serialised body and a stale timestamp', () => {
    const payload = JSON.stringify(completed, null, 2);
    const header = signStripeTestPayload(payload, WHSEC, NOW_S);
    const reason = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(PaymentWebhookError);
        return (e as PaymentWebhookError).reason;
      }
      return 'accepted';
    };
    expect(reason(() => verifyStripeEvent(payload, { 'stripe-signature': header }, { ...opts, secrets: ['whsec_wrong_0000'] }))).toBe('bad_signature');
    expect(reason(() => verifyStripeEvent(payload.replace('"paid"', '"unpaid"'), { 'stripe-signature': header }, opts))).toBe('bad_signature');
    expect(reason(() => verifyStripeEvent(JSON.stringify(JSON.parse(payload)), { 'stripe-signature': header }, opts))).toBe('bad_signature');
    const stale = signStripeTestPayload(payload, WHSEC, NOW_S - 301);
    expect(reason(() => verifyStripeEvent(payload, { 'stripe-signature': stale }, opts))).toBe('bad_signature');
    expect(reason(() => verifyStripeEvent(payload, {}, opts))).toBe('missing_signature');
    expect(reason(() => verifyStripeEvent(payload, { 'stripe-signature': header }, { ...opts, secrets: [null, ''] }))).toBe('missing_secret');
  });

  it('accepts any secret of the list (rolled secret)', () => {
    const payload = JSON.stringify(completed);
    const header = signStripeTestPayload(payload, WHSEC, NOW_S);
    expect(verifyStripeEvent(payload, { 'stripe-signature': header }, { ...opts, secrets: ['whsec_new_1111111', WHSEC] }).providerEventId).toBe('evt_1');
  });

  it('rejects an event whose livemode differs from the key mode', () => {
    const live = JSON.stringify(event('evt_live', 'checkout.session.completed', { id: 'cs_live_1', object: 'checkout.session', livemode: true }, true));
    const header = signStripeTestPayload(live, WHSEC, NOW_S);
    expect(() => verifyStripeEvent(live, { 'stripe-signature': header }, opts)).toThrow(expect.objectContaining({ reason: 'livemode_mismatch' }));
    const test = JSON.stringify(completed);
    expect(() =>
      verifyStripeEvent(test, { 'stripe-signature': signStripeTestPayload(test, WHSEC, NOW_S) }, { ...opts, expectLivemode: true }),
    ).toThrow(expect.objectContaining({ reason: 'livemode_mismatch' }));
  });

  it('refund, charge and dispute events point at the payment intent and charge', () => {
    const cases: [Record<string, unknown>, Record<string, string>][] = [
      [{ id: 're_1', object: 'refund', charge: 'ch_1', payment_intent: 'pi_1', amount: 300, status: 'succeeded' }, { refundId: 're_1', chargeId: 'ch_1', paymentIntentId: 'pi_1' }],
      [{ id: 'ch_1', object: 'charge', payment_intent: 'pi_1', metadata: { order_id: 'ord_abc' } }, { chargeId: 'ch_1', paymentIntentId: 'pi_1', orderId: 'ord_abc' }],
      [{ id: 'du_1', object: 'dispute', charge: 'ch_1', payment_intent: 'pi_1', amount: 1200, status: 'needs_response' }, { disputeId: 'du_1', chargeId: 'ch_1', paymentIntentId: 'pi_1' }],
      [{ id: 'pi_1', object: 'payment_intent', latest_charge: 'ch_1', metadata: { order_id: 'ord_abc' } }, { paymentIntentId: 'pi_1', chargeId: 'ch_1', orderId: 'ord_abc' }],
    ];
    for (const [object, refs] of cases) {
      const payload = JSON.stringify(event(`evt_${String(object.id)}`, `${String(object.object)}.updated`, object));
      const verified = verifyStripeEvent(payload, { 'stripe-signature': signStripeTestPayload(payload, WHSEC, NOW_S) }, opts);
      expect(verified.refs).toEqual(refs);
    }
  });

  it('the provider verifies with its configured secrets and clock', async () => {
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW });
    const payload = JSON.stringify(completed);
    const verified = await provider.verifyWebhook(payload, { 'stripe-signature': signStripeTestPayload(payload, WHSEC, NOW_S) });
    expect(verified.providerEventId).toBe('evt_1');
    const later = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => new Date(NOW.getTime() + 10 * 60_000) });
    await expect(later.verifyWebhook(payload, { 'stripe-signature': signStripeTestPayload(payload, WHSEC, NOW_S) })).rejects.toMatchObject({ reason: 'bad_signature' });
  });
});

describe('Stripe current state', () => {
  const intent = {
    id: 'pi_1',
    object: 'payment_intent',
    status: 'succeeded',
    amount: 1200,
    amount_received: 1200,
    currency: 'usd',
    livemode: false,
    metadata: { order_id: 'ord_abc' },
    last_payment_error: null,
    latest_charge: {
      id: 'ch_1',
      object: 'charge',
      paid: true,
      status: 'succeeded',
      created: NOW_S - 100,
      amount_refunded: 300,
      balance_transaction: { id: 'txn_1', object: 'balance_transaction', amount: 1200, fee: 65, net: 1135, currency: 'usd' },
    },
  };
  const refunds = { object: 'list', url: '/v1/refunds', has_more: false, data: [{ id: 're_1', object: 'refund', amount: 300, status: 'succeeded', created: NOW_S - 50, reason: 'requested_by_customer' }] };
  const disputes = { object: 'list', url: '/v1/disputes', has_more: false, data: [] };

  it('reads the intent with the balance transaction expanded, then refunds and disputes', async () => {
    const { fetchImpl, calls } = stubFetch([{ body: intent }, { body: refunds }, { body: disputes }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    const state = await provider.fetchState({ paymentIntentId: 'pi_1' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.stripe.com/v1/payment_intents/pi_1?expand[0]=latest_charge.balance_transaction',
      'GET https://api.stripe.com/v1/refunds?payment_intent=pi_1&limit=100',
      'GET https://api.stripe.com/v1/disputes?payment_intent=pi_1&limit=100',
    ]);
    expect(calls[0]!.headers['idempotency-key']).toBeUndefined();
    expect(state).toEqual({
      status: 'paid',
      amountMinor: 1200,
      currency: 'USD',
      paidAt: new Date((NOW_S - 100) * 1000),
      paymentIntentId: 'pi_1',
      chargeId: 'ch_1',
      feeMinor: 65,
      netMinor: 1135,
      refunds: [{ providerRefundId: 're_1', amountMinor: 300, status: 'succeeded', createdAt: new Date((NOW_S - 50) * 1000), reason: 'requested_by_customer' }],
      disputes: [],
      livemode: false,
    });
  });

  it('from a session id: session first, then the intent; fee null until the balance transaction exists', async () => {
    const session = { id: 'cs_test_1', object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: 1200, currency: 'usd', livemode: false, payment_intent: 'pi_1', customer_details: { email: 'buyer@example.test' } };
    const noFee = { ...intent, latest_charge: { ...intent.latest_charge, balance_transaction: null } };
    const { fetchImpl, calls } = stubFetch([{ body: session }, { body: noFee }, { body: { ...refunds, data: [] } }, { body: disputes }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    const state = await provider.fetchState({ sessionId: 'cs_test_1' });
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/checkout/sessions/cs_test_1');
    expect(state).toMatchObject({ status: 'paid', feeMinor: null, netMinor: null, customerEmail: 'buyer@example.test', refunds: [] });
  });

  it('an expired session without a payment intent needs one call', async () => {
    const session = { id: 'cs_test_2', object: 'checkout.session', status: 'expired', payment_status: 'unpaid', amount_total: 1200, currency: 'usd', livemode: false, payment_intent: null };
    const { fetchImpl, calls } = stubFetch([{ body: session }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    expect(await provider.fetchState({ sessionId: 'cs_test_2' })).toMatchObject({ status: 'expired', amountMinor: 1200 });
    expect(calls).toHaveLength(1);
  });

  it('an unexpected response shape is an error, not a guess', async () => {
    const { fetchImpl } = stubFetch([{ body: { id: 'pi_1', object: 'payment_intent' } }]);
    const provider = createStripeProvider({ secretKey: KEY, webhookSecrets: [WHSEC], now: () => NOW, fetch: fetchImpl });
    await expect(provider.fetchState({ paymentIntentId: 'pi_1' })).rejects.toMatchObject({ reason: 'provider' });
  });
});
