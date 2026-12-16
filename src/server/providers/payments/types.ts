/**
 * Payment provider contract (ARCHITECTURE §7). The commerce domain owns orders, webhook routes
 * and the ledger; this layer gives it three building blocks per provider: start a hosted
 * checkout, verify a webhook on its raw body, and read the provider's current truth.
 *
 * Events only tell commerce WHICH payment to refresh. State always comes from `fetchState`,
 * whose result is order-independent (see `deriveState`), so duplicate or out-of-order
 * deliveries cannot corrupt anything (REQUIREMENTS O2, O6, O7).
 *
 * Money is always integer minor units with an ISO currency (uppercase here).
 */
import { AppError } from '@/lib/errors';

export type PaymentProviderId = 'stripe' | 'mock';

export interface CheckoutInput {
  /** Our order id. Sent as `client_reference_id` and as `order_id` metadata. */
  orderId: string;
  /** Human reference, e.g. MM-001. Sent as `order_number` metadata. */
  orderNumber: string;
  /** Server-resolved price in minor units (REQUIREMENTS O1). Never a client value. */
  amountMinor: number;
  /** ISO 4217, any case. */
  currency: string;
  productName: string;
  description?: string;
  /** Absolute URL. `{CHECKOUT_SESSION_ID}` is appended as `session_id` when missing. */
  successUrl: string;
  cancelUrl: string;
  /** Pinned on the order before the first call, so a retry sends identical parameters. */
  expiresAt: Date;
  /** One per order (and per order revision). Same key + different parameters is a provider error. */
  idempotencyKey: string;
  /** Opaque ids only (campaign, creative, click). Never personal data. */
  metadata: Record<string, string>;
}

export interface CheckoutSession {
  providerSessionId: string;
  /** Where to send the buyer (303). */
  url: string;
  expiresAt: Date;
}

export interface PaymentRefs {
  sessionId?: string;
  paymentIntentId?: string;
  chargeId?: string;
  refundId?: string;
  disputeId?: string;
  /** Our order id, from `client_reference_id` or `order_id` metadata. */
  orderId?: string;
}

/** A provider event whose signature has been verified on the raw body. */
export interface VerifiedPaymentEvent {
  provider: PaymentProviderId;
  /** Stable across redeliveries: the dedupe key for `payment_events`. */
  providerEventId: string;
  type: string;
  livemode: boolean;
  createdAt: Date;
  refs: PaymentRefs;
  /** The parsed event as the provider sent it. Store it; never treat it as current state. */
  payload: Record<string, unknown>;
}

export type PaymentStatus = 'open' | 'processing' | 'paid' | 'failed' | 'expired' | 'cancelled';
export type RefundStatus = 'pending' | 'succeeded' | 'failed' | 'canceled';

export interface ProviderRefund {
  providerRefundId: string;
  amountMinor: number;
  status: RefundStatus;
  createdAt: Date;
  reason?: string;
}

export interface ProviderDispute {
  providerDisputeId: string;
  amountMinor: number;
  /** Provider vocabulary (e.g. needs_response, under_review, won, lost, warning_closed). */
  status: string;
  reason?: string;
  createdAt: Date;
}

/** The current truth to converge an order to. */
export interface ProviderPaymentState {
  status: PaymentStatus;
  amountMinor: number;
  currency: string;
  paidAt?: Date;
  paymentIntentId?: string;
  chargeId?: string;
  /** Null when the provider has not reported it yet (Stripe fills it in asynchronously). */
  feeMinor: number | null;
  netMinor: number | null;
  refunds: ProviderRefund[];
  disputes: ProviderDispute[];
  /** Personal data: commerce code only. */
  customerEmail?: string;
  livemode: boolean;
}

export interface PaymentStateRef {
  sessionId?: string;
  paymentIntentId?: string;
}

export interface PaymentProvider {
  id: PaymentProviderId;
  /** True for Stripe test keys and for the mock. */
  isTest: boolean;
  createCheckout(input: CheckoutInput): Promise<CheckoutSession>;
  verifyWebhook(rawBody: string, headers: HeaderSource): Promise<VerifiedPaymentEvent>;
  fetchState(ref: PaymentStateRef): Promise<ProviderPaymentState>;
}

/** Anything a route handler has: a `Headers`, or a plain record. */
export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

export function readHeader(headers: HeaderSource, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== lower || value === undefined) continue;
    return Array.isArray(value) ? value.join(',') : value;
  }
  return null;
}

export type PaymentWebhookErrorCode =
  | 'missing_signature'
  | 'missing_secret'
  | 'bad_signature'
  | 'livemode_mismatch'
  | 'wrong_workspace'
  | 'malformed';

/** A webhook that must not be trusted. Answer 400 (Stripe does not retry 4xx). */
export class PaymentWebhookError extends AppError {
  readonly reason: PaymentWebhookErrorCode;
  constructor(reason: PaymentWebhookErrorCode, message: string) {
    super(`payment_webhook_${reason}`, message, 400, { reason });
    this.reason = reason;
  }
}

export type PaymentProviderErrorCode =
  | 'auth'
  | 'permission'
  | 'idempotency_conflict'
  | 'invalid_request'
  | 'rate_limited'
  | 'network'
  | 'provider'
  | 'not_found';

/** A provider call failed. `outcomeUnknown` = the request may have been processed. */
export class PaymentProviderError extends AppError {
  readonly reason: PaymentProviderErrorCode;
  readonly outcomeUnknown: boolean;
  readonly providerRequestId?: string;
  constructor(
    reason: PaymentProviderErrorCode,
    message: string,
    opts: { outcomeUnknown?: boolean; providerRequestId?: string; providerCode?: string; param?: string } = {},
  ) {
    super(`payment_provider_${reason}`, message, reason === 'not_found' ? 404 : 502, {
      reason,
      outcomeUnknown: opts.outcomeUnknown ?? false,
      providerCode: opts.providerCode,
      param: opts.param,
      providerRequestId: opts.providerRequestId,
    });
    this.reason = reason;
    this.outcomeUnknown = opts.outcomeUnknown ?? false;
    this.providerRequestId = opts.providerRequestId;
  }
}
