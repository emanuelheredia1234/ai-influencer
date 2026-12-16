/**
 * Stripe adapter: hosted Checkout in payment mode, webhook verification on the raw body, and a
 * current-state read through the PaymentIntent (balance transaction expanded) plus the refund
 * and dispute lists. Written against stripe@23.3.0, which pins API version 2026-11-18.endive.
 *
 * - The client is built lazily (a missing key must not break module import) and pinned to the
 *   researched API version, so an SDK bump that changes the pin fails type-checking.
 * - Every response we read is validated with zod; the SDK's types are not trusted as data.
 */
import Stripe from 'stripe';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { deriveState, type PaymentFacts } from './derive';
import {
  PaymentProviderError,
  PaymentWebhookError,
  readHeader,
  type CheckoutInput,
  type CheckoutSession,
  type HeaderSource,
  type PaymentProvider,
  type PaymentRefs,
  type PaymentStateRef,
  type ProviderPaymentState,
  type VerifiedPaymentEvent,
} from './types';

/** What stripe@23.3.0 pins (node_modules/stripe/esm/apiVersion.js). */
export const STRIPE_API_VERSION = '2026-11-18.endive' as const;

/** Seconds. Never 0: 0 disables the recency check. */
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

/** Subscribe the webhook endpoint (created with api_version = STRIPE_API_VERSION) to exactly these. */
export const STRIPE_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'payment_intent.payment_failed',
  'charge.updated',
  'charge.refunded',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
] as const satisfies readonly Stripe.Event.Type[];

export type StripeKeyMode = 'test' | 'live' | 'unknown';

/** Mode from the key prefix: sk_/rk_/pk_, optionally org-level. Sandboxes use the test prefix. */
export function stripeKeyMode(key: string | null | undefined): StripeKeyMode {
  if (!key) return 'unknown';
  if (/^(sk|rk|pk)_(org_)?test_/.test(key)) return 'test';
  if (/^(sk|rk|pk)_(org_)?live_/.test(key)) return 'live';
  return 'unknown';
}

export function isStripeSecretKey(key: string | null | undefined): boolean {
  return Boolean(key) && /^(sk|rk)_(org_)?(test|live)_/.test(key ?? '');
}

export interface StripeClientOptions {
  /** Injected transport for tests. Never set in production. */
  fetch?: typeof fetch;
  maxNetworkRetries?: number;
  timeoutMs?: number;
}

const clients = new Map<string, Stripe>();

/** Lazily constructed client, one per key. With an injected fetch a fresh client is returned. */
export function stripeClient(secretKey: string, opts: StripeClientOptions = {}): Stripe {
  if (!isStripeSecretKey(secretKey)) {
    throw new ValidationError('The Stripe key is not a secret key (sk_… or rk_…).');
  }
  const build = () =>
    new Stripe(secretKey, {
      apiVersion: STRIPE_API_VERSION,
      // The SDK adds an idempotency key to retried POSTs on its own.
      maxNetworkRetries: opts.maxNetworkRetries ?? 2,
      timeout: opts.timeoutMs ?? 20_000,
      appInfo: { name: 'ai-influencer-studio', version: '0.1.0' },
      ...(opts.fetch ? { httpClient: Stripe.createFetchHttpClient(opts.fetch) } : {}),
    });
  if (opts.fetch || opts.maxNetworkRetries !== undefined || opts.timeoutMs !== undefined) return build();
  const hit = clients.get(secretKey);
  if (hit) return hit;
  const client = build();
  clients.set(secretKey, client);
  return client;
}

/* ───────────── checkout ───────────── */

const METADATA_KEY = /^[^[\]]{1,40}$/;

function checkoutMetadata(input: CheckoutInput): Record<string, string> {
  const metadata: Record<string, string> = { ...input.metadata, order_id: input.orderId, order_number: input.orderNumber };
  const entries = Object.entries(metadata);
  if (entries.length > 50) throw new ValidationError('Stripe accepts at most 50 metadata keys.');
  for (const [key, value] of entries) {
    if (!METADATA_KEY.test(key)) throw new ValidationError(`Metadata key "${key}" is not accepted by Stripe.`);
    if (typeof value !== 'string' || value.length > 500) throw new ValidationError(`Metadata "${key}" must be text of at most 500 characters.`);
  }
  return metadata;
}

/** Appends the literal `{CHECKOUT_SESSION_ID}` placeholder (never URL-encoded) when missing. */
export function withSessionPlaceholder(successUrl: string): string {
  if (successUrl.includes('{CHECKOUT_SESSION_ID}')) return successUrl;
  const hashAt = successUrl.indexOf('#');
  const base = hashAt >= 0 ? successUrl.slice(0, hashAt) : successUrl;
  const hash = hashAt >= 0 ? successUrl.slice(hashAt) : '';
  return `${base}${base.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}${hash}`;
}

function assertAbsoluteUrl(value: string, name: string): void {
  let url: URL;
  try {
    url = new URL(value.replace('{CHECKOUT_SESSION_ID}', 'x'));
  } catch {
    throw new ValidationError(`${name} must be an absolute URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ValidationError(`${name} must be an http(s) URL.`);
}

export function validateCheckoutInput(input: CheckoutInput, now: Date): void {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new ValidationError('The amount must be a positive whole number of minor units.');
  }
  if (!/^[A-Za-z]{3}$/.test(input.currency)) throw new ValidationError('The currency must be a three-letter ISO code.');
  if (!input.productName.trim()) throw new ValidationError('A product name is required for checkout.');
  if (!input.idempotencyKey || input.idempotencyKey.length > 255) throw new ValidationError('An idempotency key of at most 255 characters is required.');
  if (input.orderId.length > 200) throw new ValidationError('The order id is too long for client_reference_id.');
  if (Number.isNaN(input.expiresAt.getTime()) || input.expiresAt.getTime() <= now.getTime()) {
    throw new ValidationError('The checkout expiry must be in the future.');
  }
  if (input.expiresAt.getTime() - now.getTime() > 24 * 3_600_000) throw new ValidationError('A checkout can stay open for at most 24 hours.');
  assertAbsoluteUrl(input.successUrl, 'successUrl');
  assertAbsoluteUrl(input.cancelUrl, 'cancelUrl');
}

/** The exact Checkout Session parameters for an order. Pure: derived only from stored order values. */
export function buildCheckoutSessionParams(input: CheckoutInput): Stripe.Checkout.SessionCreateParams {
  const metadata = checkoutMetadata(input);
  return {
    mode: 'payment',
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: input.currency.toLowerCase(),
          unit_amount: input.amountMinor,
          product_data: {
            name: input.productName,
            ...(input.description ? { description: input.description } : {}),
          },
        },
      },
    ],
    client_reference_id: input.orderId,
    metadata,
    // Refund, charge and dispute events carry no session reference: the PaymentIntent metadata
    // is the only join key they have.
    payment_intent_data: { metadata },
    success_url: withSessionPlaceholder(input.successUrl),
    cancel_url: input.cancelUrl,
    customer_creation: 'if_required',
    expires_at: Math.floor(input.expiresAt.getTime() / 1000),
  };
}

const sessionCreatedSchema = z.looseObject({
  id: z.string().min(1),
  url: z.string().min(1).nullable().optional(),
  expires_at: z.number().int(),
  livemode: z.boolean().optional(),
});

/* ───────────── errors ───────────── */

export function mapStripeError(error: unknown, opts: { mutating: boolean }): PaymentProviderError {
  if (!(error instanceof Stripe.errors.StripeError)) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return new PaymentProviderError('network', `Stripe could not be reached: ${message.split('\n')[0]}`, { outcomeUnknown: opts.mutating });
  }
  const base = {
    providerRequestId: error.requestId ?? undefined,
    providerCode: error.code ?? undefined,
    param: error.param ?? undefined,
  };
  // The SDK prefixes the request id and may add lines that name the masked secret: keep line one.
  const message = String(error.message ?? '').split('\n')[0] ?? 'Stripe error';
  if (error instanceof Stripe.errors.StripeAuthenticationError) return new PaymentProviderError('auth', 'Stripe rejected the key.', base);
  if (error instanceof Stripe.errors.StripePermissionError) return new PaymentProviderError('permission', 'The Stripe key lacks a permission this needs.', base);
  if (error instanceof Stripe.errors.StripeIdempotencyError) {
    return new PaymentProviderError('idempotency_conflict', 'The same idempotency key was sent with different parameters.', base);
  }
  if (error instanceof Stripe.errors.StripeRateLimitError) return new PaymentProviderError('rate_limited', 'Stripe is rate limiting requests.', base);
  if (error instanceof Stripe.errors.StripeConnectionError) {
    return new PaymentProviderError('network', `Stripe could not be reached: ${message}`, { ...base, outcomeUnknown: opts.mutating });
  }
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    if (error.statusCode === 404) return new PaymentProviderError('not_found', 'Stripe has no such object.', base);
    return new PaymentProviderError('invalid_request', `Stripe refused the request: ${message}`, base);
  }
  return new PaymentProviderError('provider', `Stripe failed: ${message}`, { ...base, outcomeUnknown: opts.mutating });
}

async function call<T>(mutating: boolean, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapStripeError(error, { mutating });
  }
}

export async function createStripeCheckout(stripe: Stripe, input: CheckoutInput, now: Date): Promise<CheckoutSession> {
  validateCheckoutInput(input, now);
  const params = buildCheckoutSessionParams(input);
  const created = await call(true, () => stripe.checkout.sessions.create(params, { idempotencyKey: input.idempotencyKey }));
  const parsed = sessionCreatedSchema.safeParse(created);
  if (!parsed.success || !parsed.data.url) {
    throw new PaymentProviderError('provider', 'Stripe returned a checkout session without a payment page URL.');
  }
  return { providerSessionId: parsed.data.id, url: parsed.data.url, expiresAt: new Date(parsed.data.expires_at * 1000) };
}

/* ───────────── webhooks ───────────── */

const idOrObject = z.union([z.string(), z.looseObject({ id: z.string() })]).nullable().optional();
const idOf = (value: z.infer<typeof idOrObject>): string | undefined =>
  value == null ? undefined : typeof value === 'string' ? value : value.id;

const eventEnvelope = z.looseObject({
  id: z.string().min(1),
  type: z.string().min(1),
  livemode: z.boolean(),
  created: z.number().int(),
  data: z.looseObject({
    object: z.looseObject({
      id: z.string().optional(),
      object: z.string().optional(),
      client_reference_id: z.string().nullable().optional(),
      metadata: z.record(z.string(), z.string()).nullable().optional(),
      payment_intent: idOrObject,
      charge: idOrObject,
      latest_charge: idOrObject,
    }),
  }),
});

/** Which objects an event points at. Event payloads are never applied as state. */
export function stripeEventRefs(event: z.infer<typeof eventEnvelope>): PaymentRefs {
  const obj = event.data.object;
  const refs: PaymentRefs = {};
  const kind = obj.object ?? '';
  const metadataOrder = obj.metadata?.order_id;
  switch (kind) {
    case 'checkout.session':
      refs.sessionId = obj.id;
      refs.paymentIntentId = idOf(obj.payment_intent);
      break;
    case 'payment_intent':
      refs.paymentIntentId = obj.id;
      refs.chargeId = idOf(obj.latest_charge);
      break;
    case 'charge':
      refs.chargeId = obj.id;
      refs.paymentIntentId = idOf(obj.payment_intent);
      break;
    case 'refund':
      refs.refundId = obj.id;
      refs.chargeId = idOf(obj.charge);
      refs.paymentIntentId = idOf(obj.payment_intent);
      break;
    case 'dispute':
      refs.disputeId = obj.id;
      refs.chargeId = idOf(obj.charge);
      refs.paymentIntentId = idOf(obj.payment_intent);
      break;
    default:
      break;
  }
  const orderId = obj.client_reference_id ?? metadataOrder;
  if (orderId) refs.orderId = orderId;
  for (const key of Object.keys(refs) as (keyof PaymentRefs)[]) if (refs[key] === undefined) delete refs[key];
  return refs;
}

export interface StripeWebhookOptions {
  /** One or more `whsec_` secrets (rolled secret, CLI and Dashboard endpoints). */
  secrets: readonly (string | null | undefined)[];
  /** The key's mode: events from the other mode are rejected. */
  expectLivemode: boolean;
  /** Milliseconds; defaults to the wall clock inside the SDK. */
  nowMs?: number;
  toleranceSeconds?: number;
}

/**
 * Verify a Stripe webhook on the exact raw body (`await req.text()`, never re-serialised JSON).
 * Needs no API key: usable from the webhook route before the workspace is known.
 */
export function verifyStripeEvent(rawBody: string, headers: HeaderSource, opts: StripeWebhookOptions): VerifiedPaymentEvent {
  const signature = readHeader(headers, 'stripe-signature');
  if (!signature) throw new PaymentWebhookError('missing_signature', 'The Stripe-Signature header is missing.');
  const secrets = opts.secrets.filter((s): s is string => typeof s === 'string' && s.length > 0);
  if (secrets.length === 0) throw new PaymentWebhookError('missing_secret', 'No Stripe webhook signing secret is configured.');
  let verified: unknown = null;
  for (const secret of secrets) {
    try {
      verified = Stripe.webhooks.constructEvent(
        rawBody,
        signature,
        secret,
        opts.toleranceSeconds ?? STRIPE_WEBHOOK_TOLERANCE_SECONDS,
        undefined,
        opts.nowMs,
      );
      break;
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeSignatureVerificationError)) {
        throw new PaymentWebhookError('malformed', 'The Stripe webhook body could not be read.');
      }
    }
  }
  if (verified === null) throw new PaymentWebhookError('bad_signature', 'The Stripe webhook signature does not match.');
  const parsed = eventEnvelope.safeParse(verified);
  if (!parsed.success) throw new PaymentWebhookError('malformed', 'The Stripe webhook is not an event this app understands.');
  const event = parsed.data;
  if (event.livemode !== opts.expectLivemode) {
    throw new PaymentWebhookError(
      'livemode_mismatch',
      event.livemode ? 'A live-mode event reached a test-mode deployment.' : 'A test-mode event reached a live-mode deployment.',
    );
  }
  return {
    provider: 'stripe',
    providerEventId: event.id,
    type: event.type,
    livemode: event.livemode,
    createdAt: new Date(event.created * 1000),
    refs: stripeEventRefs(event),
    payload: verified as Record<string, unknown>,
  };
}

/** Test helper: a correctly signed `stripe-signature` header for an exact payload string. */
export function signStripeTestPayload(payload: string, secret: string, timestampSeconds: number): string {
  return Stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: timestampSeconds });
}

/* ───────────── current state ───────────── */

const balanceSchema = z.looseObject({ id: z.string(), fee: z.number().int(), net: z.number().int() });
const chargeSchema = z.looseObject({
  id: z.string(),
  paid: z.boolean(),
  status: z.string().nullable().optional(),
  created: z.number().int(),
  balance_transaction: z.union([z.string(), balanceSchema]).nullable().optional(),
});
const intentSchema = z.looseObject({
  id: z.string(),
  status: z.string(),
  amount: z.number().int(),
  currency: z.string(),
  livemode: z.boolean(),
  last_payment_error: z.unknown().nullable().optional(),
  latest_charge: z.union([z.string(), chargeSchema]).nullable().optional(),
});
const refundSchema = z.looseObject({
  id: z.string(),
  amount: z.number().int(),
  status: z.string().nullable(),
  created: z.number().int(),
  reason: z.string().nullable().optional(),
});
const disputeSchema = z.looseObject({
  id: z.string(),
  amount: z.number().int(),
  status: z.string(),
  reason: z.string().nullable().optional(),
  created: z.number().int(),
});
const sessionSchema = z.looseObject({
  id: z.string(),
  status: z.enum(['open', 'complete', 'expired']).nullable(),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']).nullable(),
  amount_total: z.number().int().nullable(),
  currency: z.string().nullable(),
  livemode: z.boolean(),
  payment_intent: idOrObject,
  customer_details: z.looseObject({ email: z.string().nullable().optional() }).nullable().optional(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new PaymentProviderError('provider', `Stripe returned an unexpected ${what}.`);
  return result.data;
}

/**
 * Current truth for one payment: session (when given) → PaymentIntent with
 * `latest_charge.balance_transaction` expanded → refunds list → disputes list.
 * The fee is null until Stripe creates the balance transaction (`charge.updated` signals it).
 */
export async function fetchStripeState(stripe: Stripe, ref: PaymentStateRef, fallbackLivemode: boolean): Promise<ProviderPaymentState> {
  if (!ref.sessionId && !ref.paymentIntentId) throw new ValidationError('A session id or a payment intent id is required.');
  let session: z.infer<typeof sessionSchema> | null = null;
  if (ref.sessionId) {
    const id = ref.sessionId;
    session = parse(sessionSchema, await call(false, () => stripe.checkout.sessions.retrieve(id)), 'checkout session');
  }
  const paymentIntentId = ref.paymentIntentId ?? idOf(session?.payment_intent);
  const facts: PaymentFacts = {
    currency: session?.currency ?? 'usd',
    livemode: session?.livemode ?? fallbackLivemode,
    session: session
      ? {
          status: session.status,
          paymentStatus: session.payment_status,
          amountTotalMinor: session.amount_total,
          currency: session.currency,
          customerEmail: session.customer_details?.email ?? null,
        }
      : null,
    refunds: [],
    disputes: [],
  };
  if (paymentIntentId) {
    const pi = parse(
      intentSchema,
      await call(false, () => stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge.balance_transaction'] })),
      'payment intent',
    );
    const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const balance = charge?.balance_transaction && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
    const refunds = await call(false, () => stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 }).autoPagingToArray({ limit: 1000 }));
    const disputes = await call(false, () => stripe.disputes.list({ payment_intent: paymentIntentId, limit: 100 }).autoPagingToArray({ limit: 1000 }));
    facts.livemode = pi.livemode;
    facts.currency = pi.currency;
    facts.intent = {
      id: pi.id,
      status: pi.status,
      amountMinor: pi.amount,
      currency: pi.currency,
      hasPaymentError: pi.last_payment_error != null,
    };
    facts.charge = charge ? { id: charge.id, paid: charge.paid, status: charge.status ?? null, createdAt: new Date(charge.created * 1000) } : null;
    facts.balance = balance ? { feeMinor: balance.fee, netMinor: balance.net } : null;
    facts.refunds = refunds.map((r) => {
      const row = parse(refundSchema, r, 'refund');
      return { id: row.id, amountMinor: row.amount, status: row.status, createdAt: new Date(row.created * 1000), reason: row.reason ?? null };
    });
    facts.disputes = disputes.map((d) => {
      const row = parse(disputeSchema, d, 'dispute');
      return { id: row.id, amountMinor: row.amount, status: row.status, reason: row.reason ?? null, createdAt: new Date(row.created * 1000) };
    });
  }
  return deriveState(facts);
}

/* ───────────── provider ───────────── */

export interface StripeProviderConfig {
  secretKey: string;
  /** Webhook signing secrets accepted by `verifyWebhook`. */
  webhookSecrets: readonly (string | null | undefined)[];
  now: () => Date;
  fetch?: typeof fetch;
}

export function createStripeProvider(config: StripeProviderConfig): PaymentProvider {
  const mode = stripeKeyMode(config.secretKey);
  if (mode === 'unknown' || !isStripeSecretKey(config.secretKey)) {
    throw new ValidationError('The Stripe key is not a secret key (sk_… or rk_…).');
  }
  const client = () => stripeClient(config.secretKey, config.fetch ? { fetch: config.fetch } : {});
  return {
    id: 'stripe',
    isTest: mode === 'test',
    createCheckout: (input) => createStripeCheckout(client(), input, config.now()),
    verifyWebhook: async (rawBody, headers) =>
      verifyStripeEvent(rawBody, headers, {
        secrets: config.webhookSecrets,
        expectLivemode: mode === 'live',
        nowMs: config.now().getTime(),
      }),
    fetchState: (ref) => fetchStripeState(client(), ref, mode === 'live'),
  };
}
