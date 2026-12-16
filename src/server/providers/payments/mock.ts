/**
 * Mock payment provider: the default with no Stripe key and always in demo workspaces.
 *
 * State lives in `simulator_records` (provider `mock_payments`), so a mock checkout behaves the
 * same after a restart and across processes, and is deterministic given `ctx.now()`.
 *
 * The control functions are what the mock checkout page, the tests and the demo seed call.
 * Each one changes the simulated payment and returns a signed event shaped like the commerce
 * webhook route expects. Event ids are stable: calling a control again for the same fact
 * returns the identical event (same bytes), which is how a duplicate delivery is simulated.
 */
import { z } from 'zod';
import { hmacHex, sha256Hex, verifyHmacHex } from '@/lib/crypto';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { assertCanWrite, logActivity, type Ctx } from '@/server/core';
import { deriveState, type PaymentFacts } from './derive';
import { insertSimIfAbsent, readSim, updateSim, type SimData } from './sim-store';
import { validateCheckoutInput } from './stripe';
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

export const MOCK_PROVIDER = 'mock_payments';
export const MOCK_SIGNATURE_HEADER = 'x-mock-signature';
const HMAC_PURPOSE = 'payments:mock-webhook';

const refundRow = z.object({
  id: z.string(),
  amountMinor: z.number().int(),
  status: z.enum(['pending', 'succeeded', 'failed', 'canceled']),
  createdAt: z.string(),
  reason: z.string().optional(),
});
const disputeRow = z.object({
  id: z.string(),
  amountMinor: z.number().int(),
  status: z.string(),
  reason: z.string().optional(),
  createdAt: z.string(),
});

const sessionSchema = z.object({
  sessionId: z.string(),
  paymentIntentId: z.string(),
  chargeId: z.string(),
  orderId: z.string(),
  orderNumber: z.string(),
  idempotencyKey: z.string(),
  amountMinor: z.number().int(),
  currency: z.string(),
  productName: z.string(),
  successUrl: z.string(),
  cancelUrl: z.string(),
  url: z.string(),
  metadata: z.record(z.string(), z.string()),
  createdAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(['open', 'complete', 'expired']),
  payment: z.enum(['unpaid', 'failed', 'paid']),
  failures: z.number().int(),
  paidAt: z.string().nullable(),
  feeMinor: z.number().int().nullable(),
  customerEmail: z.string().nullable(),
  refunds: z.array(refundRow),
  disputes: z.array(disputeRow),
});
export type MockSession = z.infer<typeof sessionSchema>;

const storedEventSchema = z.object({
  providerEventId: z.string(),
  type: z.string(),
  rawBody: z.string(),
  signature: z.string(),
});

/** A signed mock event, ready to POST to the mock webhook route (`/api/webhooks/mock`). */
export interface MockPaymentEvent {
  providerEventId: string;
  type: string;
  rawBody: string;
  headers: Record<string, string>;
}

function parseSession(data: SimData | null, sessionId: string): MockSession {
  if (!data) throw new NotFoundError('Mock checkout session');
  const parsed = sessionSchema.safeParse(data);
  if (!parsed.success) throw new Error(`Mock checkout session ${sessionId} is unreadable.`);
  return parsed.data;
}

function idSuffix(ctx: Ctx, idempotencyKey: string): string {
  return sha256Hex(`${ctx.workspaceId}:${idempotencyKey}`).slice(0, 24);
}

function mockCheckoutUrl(successUrl: string, orderId: string): string {
  const origin = new URL(successUrl.replace('{CHECKOUT_SESSION_ID}', 'x')).origin;
  return `${origin}/checkout/mock/${encodeURIComponent(orderId)}`;
}

/** True when the session is past its expiry and still unpaid (deterministic given ctx.now()). */
function effectiveStatus(session: MockSession, now: Date): MockSession['status'] {
  if (session.status === 'open' && session.payment !== 'paid' && now.getTime() >= new Date(session.expiresAt).getTime()) return 'expired';
  return session.status;
}

export function mockFacts(session: MockSession, now: Date): PaymentFacts {
  const status = effectiveStatus(session, now);
  const paid = session.payment === 'paid';
  return {
    currency: session.currency,
    livemode: false,
    session: {
      status,
      paymentStatus: paid ? 'paid' : 'unpaid',
      amountTotalMinor: session.amountMinor,
      currency: session.currency,
      customerEmail: session.customerEmail,
    },
    intent: {
      id: session.paymentIntentId,
      status: paid ? 'succeeded' : status === 'expired' ? 'canceled' : 'requires_payment_method',
      amountMinor: session.amountMinor,
      currency: session.currency,
      hasPaymentError: session.payment === 'failed',
    },
    charge: paid
      ? {
          id: session.chargeId,
          paid: true,
          status: 'succeeded',
          createdAt: session.paidAt ? new Date(session.paidAt) : null,
        }
      : null,
    balance:
      paid && session.feeMinor !== null
        ? {
            feeMinor: session.feeMinor,
            netMinor: session.amountMinor - session.feeMinor,
          }
        : null,
    refunds: session.refunds.map((r) => ({
      id: r.id,
      amountMinor: r.amountMinor,
      status: r.status,
      createdAt: new Date(r.createdAt),
      reason: r.reason ?? null,
    })),
    disputes: session.disputes.map((d) => ({
      id: d.id,
      amountMinor: d.amountMinor,
      status: d.status,
      reason: d.reason ?? null,
      createdAt: new Date(d.createdAt),
    })),
    paidAt: session.paidAt ? new Date(session.paidAt) : null,
    customerEmail: session.customerEmail,
  };
}

/* ───────────── signed events ───────────── */

/**
 * The signing key is derived per workspace from the app secret, so a signature made for one
 * workspace never verifies as another's, even though anyone can drive the public mock page.
 */
function hmacPurpose(workspaceId: string): string {
  return `${HMAC_PURPOSE}:${workspaceId}`;
}

function signMock(workspaceId: string, rawBody: string, timestamp: number): string {
  return `t=${timestamp},v1=${hmacHex(hmacPurpose(workspaceId), `${timestamp}.${rawBody}`)}`;
}

function eventObject(session: MockSession, kind: 'checkout.session' | 'payment_intent' | 'refund' | 'dispute', extra: Record<string, unknown> = {}) {
  const base = {
    session_id: session.sessionId,
    order_id: session.orderId,
    payment_intent: session.paymentIntentId,
    charge: session.payment === 'paid' ? session.chargeId : null,
    currency: session.currency.toLowerCase(),
  };
  const id = kind === 'checkout.session' ? session.sessionId : kind === 'payment_intent' ? session.paymentIntentId : String(extra.id ?? '');
  return { object: kind, ...base, id, ...extra };
}

/** Build, sign and store an event once; later calls with the same id return the identical event. */
async function issueEvent(ctx: Ctx, providerEventId: string, type: string, object: Record<string, unknown>): Promise<MockPaymentEvent> {
  const created = Math.floor(ctx.now().getTime() / 1000);
  const rawBody = JSON.stringify({
    id: providerEventId,
    object: 'event',
    type,
    livemode: false,
    created,
    workspace_id: ctx.workspaceId,
    data: { object },
  });
  const { data } = await insertSimIfAbsent(ctx, MOCK_PROVIDER, 'event', providerEventId, {
    providerEventId,
    type,
    rawBody,
    signature: signMock(ctx.workspaceId, rawBody, created),
  });
  const stored = storedEventSchema.parse(data);
  return {
    providerEventId: stored.providerEventId,
    type: stored.type,
    rawBody: stored.rawBody,
    headers: {
      'content-type': 'application/json',
      [MOCK_SIGNATURE_HEADER]: stored.signature,
    },
  };
}

async function storedEvent(ctx: Ctx, providerEventId: string): Promise<MockPaymentEvent | null> {
  const data = await readSim(ctx, MOCK_PROVIDER, 'event', providerEventId);
  if (!data) return null;
  const stored = storedEventSchema.parse(data);
  return {
    providerEventId: stored.providerEventId,
    type: stored.type,
    rawBody: stored.rawBody,
    headers: {
      'content-type': 'application/json',
      [MOCK_SIGNATURE_HEADER]: stored.signature,
    },
  };
}

const mockEnvelope = z.object({
  id: z.string().regex(/^mevt_/),
  object: z.literal('event'),
  type: z.string().min(1),
  livemode: z.literal(false),
  created: z.number().int(),
  workspace_id: z.string().min(1),
  data: z.object({
    object: z.looseObject({
      object: z.enum(['checkout.session', 'payment_intent', 'refund', 'dispute']),
      id: z.string(),
      session_id: z.string(),
      order_id: z.string(),
      payment_intent: z.string(),
      charge: z.string().nullable(),
    }),
  }),
});

const workspaceProbe = z.looseObject({
  workspace_id: z.string().min(1).max(200),
});

export interface MockWebhookOptions {
  /** Reject an event that belongs to another workspace (the ctx-bound provider always sets it). */
  expectWorkspaceId?: string;
}

/**
 * Verify a mock event on its raw body. Needs no ctx: the body names its workspace, and the
 * signature is checked with that workspace's key, so the signed `workspace_id` is authentic and
 * the route may resolve the workspace from it. Pass `expectWorkspaceId` when the workspace is
 * already known; the ctx-bound provider does.
 */
export function verifyMockPaymentEvent(rawBody: string, headers: HeaderSource, opts: MockWebhookOptions = {}): VerifiedPaymentEvent {
  const header = readHeader(headers, MOCK_SIGNATURE_HEADER);
  if (!header) throw new PaymentWebhookError('missing_signature', 'The mock signature header is missing.');
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1 || !/^\d+$/.test(t) || !/^[0-9a-f]{64}$/.test(v1)) throw new PaymentWebhookError('bad_signature', 'The mock signature header is malformed.');
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new PaymentWebhookError('malformed', 'The mock event is not JSON.');
  }
  const probe = workspaceProbe.safeParse(json);
  if (!probe.success) throw new PaymentWebhookError('malformed', 'The mock event names no workspace.');
  if (!verifyHmacHex(hmacPurpose(probe.data.workspace_id), `${t}.${rawBody}`, v1)) {
    throw new PaymentWebhookError('bad_signature', 'The mock event signature does not match.');
  }
  if (opts.expectWorkspaceId !== undefined && probe.data.workspace_id !== opts.expectWorkspaceId) {
    throw new PaymentWebhookError('wrong_workspace', 'The mock event belongs to another workspace.');
  }
  const parsed = mockEnvelope.safeParse(json);
  if (!parsed.success) throw new PaymentWebhookError('malformed', 'The mock event has an unexpected shape.');
  const event = parsed.data;
  const obj = event.data.object;
  const refs: PaymentRefs = {
    sessionId: obj.session_id,
    paymentIntentId: obj.payment_intent,
    orderId: obj.order_id,
  };
  if (obj.charge) refs.chargeId = obj.charge;
  if (obj.object === 'refund') refs.refundId = obj.id;
  if (obj.object === 'dispute') refs.disputeId = obj.id;
  return {
    provider: 'mock',
    providerEventId: event.id,
    type: event.type,
    livemode: false,
    createdAt: new Date(event.created * 1000),
    refs,
    payload: json as Record<string, unknown>,
  };
}

/* ───────────── provider ───────────── */

async function createMockCheckout(ctx: Ctx, input: CheckoutInput): Promise<CheckoutSession> {
  validateCheckoutInput(input, ctx.now());
  const suffix = idSuffix(ctx, input.idempotencyKey);
  const sessionId = `mcs_test_${suffix}`;
  const session: MockSession = {
    sessionId,
    paymentIntentId: `mpi_test_${suffix}`,
    chargeId: `mch_test_${suffix}`,
    orderId: input.orderId,
    orderNumber: input.orderNumber,
    idempotencyKey: input.idempotencyKey,
    amountMinor: input.amountMinor,
    currency: input.currency.toUpperCase(),
    productName: input.productName,
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
    url: mockCheckoutUrl(input.successUrl, input.orderId),
    metadata: {
      ...input.metadata,
      order_id: input.orderId,
      order_number: input.orderNumber,
    },
    createdAt: ctx.now().toISOString(),
    expiresAt: input.expiresAt.toISOString(),
    status: 'open',
    payment: 'unpaid',
    failures: 0,
    paidAt: null,
    feeMinor: null,
    customerEmail: null,
    refunds: [],
    disputes: [],
  };
  return ctx.db(async () => {
    const { data, created } = await insertSimIfAbsent(ctx, MOCK_PROVIDER, 'session', sessionId, session);
    const stored = parseSession(data, sessionId);
    if (!created) {
      // Same key, different parameters: Stripe answers with an idempotency error; so do we.
      if (stored.orderId !== input.orderId || stored.amountMinor !== input.amountMinor || stored.currency !== session.currency) {
        throw new PaymentProviderError('idempotency_conflict', 'The same idempotency key was sent with different parameters.');
      }
    } else {
      await insertSimIfAbsent(ctx, MOCK_PROVIDER, 'intent', stored.paymentIntentId, { sessionId });
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'mock_checkout.opened',
        summary: `Simulated checkout opened for order ${stored.orderNumber}.`,
        subjectType: 'mock_checkout',
        subjectId: sessionId,
        orderId: stored.orderId,
      });
    }
    return {
      providerSessionId: stored.sessionId,
      url: stored.url,
      expiresAt: new Date(stored.expiresAt),
    };
  });
}

async function sessionIdFor(ctx: Ctx, ref: PaymentStateRef): Promise<string> {
  if (ref.sessionId) return ref.sessionId;
  if (!ref.paymentIntentId) throw new ValidationError('A session id or a payment intent id is required.');
  const data = await readSim(ctx, MOCK_PROVIDER, 'intent', ref.paymentIntentId);
  const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : null;
  if (!sessionId) throw new PaymentProviderError('not_found', 'The mock provider has no such payment.');
  return sessionId;
}

export async function getMockSession(ctx: Ctx, sessionId: string): Promise<MockSession | null> {
  const data = await readSim(ctx, MOCK_PROVIDER, 'session', sessionId);
  return data ? parseSession(data, sessionId) : null;
}

export async function fetchMockState(ctx: Ctx, ref: PaymentStateRef): Promise<ProviderPaymentState> {
  const sessionId = await sessionIdFor(ctx, ref);
  const data = await readSim(ctx, MOCK_PROVIDER, 'session', sessionId);
  if (!data) throw new PaymentProviderError('not_found', 'The mock provider has no such checkout session.');
  return deriveState(mockFacts(parseSession(data, sessionId), ctx.now()));
}

export function createMockPaymentProvider(ctx: Ctx): PaymentProvider {
  return {
    id: 'mock',
    isTest: true,
    createCheckout: (input) => createMockCheckout(ctx, input),
    verifyWebhook: async (rawBody, headers) =>
      verifyMockPaymentEvent(rawBody, headers, {
        expectWorkspaceId: ctx.workspaceId,
      }),
    fetchState: (ref) => fetchMockState(ctx, ref),
  };
}

/* ───────────── controls (mock page, tests, demo seed) ───────────── */

type Change = {
  session: MockSession;
  event: { id: string; type: string; object: Record<string, unknown> } | null;
  log?: { action: string; summary: string };
};

/** Lock the session, apply one change, log it, then issue (or re-issue) the event. */
async function control(ctx: Ctx, sessionId: string, fn: (session: MockSession) => Change): Promise<MockPaymentEvent> {
  return ctx.db(async () => {
    const change = await updateSim(ctx, MOCK_PROVIDER, 'session', sessionId, (current) => {
      const session = parseSession(current, sessionId);
      const result = fn(session);
      return { data: result.log ? result.session : null, result };
    });
    if (!change.event) throw new Error('Mock control produced no event.');
    const existing = await storedEvent(ctx, change.event.id);
    if (existing) return existing;
    if (change.log) {
      await logActivity(ctx, {
        workflow: 'commerce',
        action: change.log.action,
        summary: change.log.summary,
        subjectType: 'mock_checkout',
        subjectId: sessionId,
        orderId: change.session.orderId,
      });
    }
    return issueEvent(ctx, change.event.id, change.event.type, change.event.object);
  });
}

/** Event ids embed the session suffix (itself unique per workspace), so they are globally unique. */
function eventId(session: MockSession, suffix: string): string {
  return `mevt_${session.sessionId.replace(/^mcs_test_/, '')}_${suffix}`;
}

/**
 * Refund and dispute ids are unique at the provider (as at Stripe, and as the commerce tables'
 * unique indexes on the provider id assume). Claim the id for this session inside the caller's
 * transaction; an id already used on another session is refused.
 */
async function claimProviderObjectId(ctx: Ctx, kind: 'refund' | 'dispute', id: string, sessionId: string): Promise<void> {
  const { data } = await insertSimIfAbsent(ctx, MOCK_PROVIDER, `${kind}_id`, id, { sessionId });
  if (data.sessionId !== sessionId) {
    throw new ConflictError(`This ${kind} id is already used by another simulated payment.`);
  }
}

/** The buyer pays. Fee defaults to the workspace's assumed fee per order. Repeat = same event. */
export async function mockPay(ctx: Ctx, sessionId: string, opts: { email?: string; feeMinor?: number } = {}): Promise<MockPaymentEvent> {
  const now = ctx.now();
  return control(ctx, sessionId, (session) => {
    const paidEvent = (s: MockSession) => ({
      id: eventId(s, 'paid'),
      type: 'checkout.session.completed',
      object: eventObject(s, 'checkout.session', {
        status: 'complete',
        payment_status: 'paid',
        amount_total: s.amountMinor,
      }),
    });
    if (session.payment === 'paid') return { session, event: paidEvent(session) };
    if (effectiveStatus(session, now) === 'expired') throw new ConflictError('This simulated checkout has expired.');
    // An explicit fee is validated; the default (the workspace's assumed fee) is capped at the
    // amount, so a cheap order stays payable on the public mock page.
    const assumed = Math.max(0, Math.trunc(ctx.workspace.settings.assumedFeeMinorPerOrder));
    const feeMinor = opts.feeMinor ?? Math.min(assumed, session.amountMinor);
    if (!Number.isSafeInteger(feeMinor) || feeMinor < 0 || feeMinor > session.amountMinor)
      throw new ValidationError('The simulated fee must be between zero and the amount.');
    const next: MockSession = {
      ...session,
      status: 'complete',
      payment: 'paid',
      paidAt: now.toISOString(),
      feeMinor,
      customerEmail: opts.email ?? session.customerEmail,
    };
    return {
      session: next,
      event: paidEvent(next),
      log: {
        action: 'mock_payment.paid',
        summary: `Simulated payment succeeded for order ${session.orderNumber}.`,
      },
    };
  });
}

/** A payment attempt is declined. The session stays open: the buyer may try again. */
export async function mockFail(ctx: Ctx, sessionId: string): Promise<MockPaymentEvent> {
  const now = ctx.now();
  return control(ctx, sessionId, (session) => {
    const failedEvent = (s: MockSession) => ({
      id: eventId(s, `failed_${s.failures}`),
      type: 'payment_intent.payment_failed',
      object: eventObject(s, 'payment_intent', {
        status: 'requires_payment_method',
      }),
    });
    if (session.payment === 'paid') throw new ConflictError('This simulated payment already succeeded.');
    if (session.payment === 'failed') return { session, event: failedEvent(session) };
    if (effectiveStatus(session, now) === 'expired') throw new ConflictError('This simulated checkout has expired.');
    const next: MockSession = {
      ...session,
      payment: 'failed',
      failures: session.failures + 1,
    };
    return {
      session: next,
      event: failedEvent(next),
      log: {
        action: 'mock_payment.failed',
        summary: `Simulated payment declined for order ${session.orderNumber}.`,
      },
    };
  });
}

/** The checkout expires unpaid. */
export async function mockExpire(ctx: Ctx, sessionId: string): Promise<MockPaymentEvent> {
  return control(ctx, sessionId, (session) => {
    const expiredEvent = (s: MockSession) => ({
      id: eventId(s, 'expired'),
      type: 'checkout.session.expired',
      object: eventObject(s, 'checkout.session', {
        status: 'expired',
        payment_status: 'unpaid',
      }),
    });
    if (session.payment === 'paid') throw new ConflictError('A paid checkout cannot expire.');
    if (session.status === 'expired') return { session, event: expiredEvent(session) };
    const next: MockSession = { ...session, status: 'expired' };
    return {
      session: next,
      event: expiredEvent(next),
      log: {
        action: 'mock_checkout.expired',
        summary: `Simulated checkout expired for order ${session.orderNumber}.`,
      },
    };
  });
}

/** Refund part or all of a paid payment. Idempotent on the refund id. */
export async function mockRefund(
  ctx: Ctx,
  sessionId: string,
  opts: { providerRefundId: string; amountMinor: number; reason?: string },
): Promise<MockPaymentEvent> {
  assertCanWrite(ctx);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(opts.providerRefundId)) throw new ValidationError('The refund id must be 1–100 letters, digits, - or _.');
  if (!Number.isSafeInteger(opts.amountMinor) || opts.amountMinor <= 0)
    throw new ValidationError('The refund amount must be a positive whole number of minor units.');
  const now = ctx.now();
  return ctx.db(async () => {
    await claimProviderObjectId(ctx, 'refund', opts.providerRefundId, sessionId);
    return control(ctx, sessionId, (session) => {
      const refundEvent = (s: MockSession, r: MockSession['refunds'][number]) => ({
        id: eventId(s, `refund_${r.id}`),
        type: 'refund.created',
        object: eventObject(s, 'refund', {
          id: r.id,
          amount: r.amountMinor,
          status: r.status,
        }),
      });
      const existing = session.refunds.find((r) => r.id === opts.providerRefundId);
      if (existing) {
        if (existing.amountMinor !== opts.amountMinor) throw new ConflictError('This refund id was already used for a different amount.');
        return { session, event: refundEvent(session, existing) };
      }
      if (session.payment !== 'paid') throw new ConflictError('Only a paid payment can be refunded.');
      if (session.disputes.some((d) => !['won', 'lost', 'warning_closed', 'prevented'].includes(d.status))) {
        throw new ConflictError('A payment with an open dispute cannot be refunded.');
      }
      const refunded = session.refunds.filter((r) => r.status === 'succeeded' || r.status === 'pending').reduce((t, r) => t + r.amountMinor, 0);
      if (refunded + opts.amountMinor > session.amountMinor) throw new ValidationError('The refund would exceed the amount paid.');
      const refund = {
        id: opts.providerRefundId,
        amountMinor: opts.amountMinor,
        status: 'succeeded' as const,
        createdAt: now.toISOString(),
        ...(opts.reason ? { reason: opts.reason } : {}),
      };
      const next: MockSession = {
        ...session,
        refunds: [...session.refunds, refund],
      };
      return {
        session: next,
        event: refundEvent(next, refund),
        log: {
          action: 'mock_payment.refunded',
          summary: `Simulated refund ${refund.id} of ${refund.amountMinor} minor units for order ${session.orderNumber}.`,
        },
      };
    });
  });
}

/** Open or move a dispute. Same dispute id and status again = same event. */
export async function mockDispute(
  ctx: Ctx,
  sessionId: string,
  opts: {
    providerDisputeId: string;
    amountMinor?: number;
    reason?: string;
    status?: string;
  },
): Promise<MockPaymentEvent> {
  assertCanWrite(ctx);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(opts.providerDisputeId)) throw new ValidationError('The dispute id must be 1–100 letters, digits, - or _.');
  const status = opts.status ?? 'needs_response';
  if (!/^[a-z_]{2,40}$/.test(status)) throw new ValidationError('The dispute status must be a provider status word.');
  const now = ctx.now();
  return ctx.db(async () => {
    await claimProviderObjectId(ctx, 'dispute', opts.providerDisputeId, sessionId);
    return control(ctx, sessionId, (session) => {
      if (session.payment !== 'paid') throw new ConflictError('Only a paid payment can be disputed.');
      const existing = session.disputes.find((d) => d.id === opts.providerDisputeId);
      const amountMinor = existing?.amountMinor ?? opts.amountMinor ?? session.amountMinor;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > session.amountMinor)
        throw new ValidationError('The disputed amount must be between one minor unit and the amount paid.');
      const type = existing
        ? ['won', 'lost', 'warning_closed', 'prevented'].includes(status)
          ? 'charge.dispute.closed'
          : 'charge.dispute.updated'
        : 'charge.dispute.created';
      const dispute = existing
        ? { ...existing, status }
        : {
            id: opts.providerDisputeId,
            amountMinor,
            status,
            createdAt: now.toISOString(),
            ...(opts.reason ? { reason: opts.reason } : {}),
          };
      const event = {
        id: eventId(session, `dispute_${dispute.id}_${status}`),
        type,
        object: eventObject(session, 'dispute', {
          id: dispute.id,
          amount: dispute.amountMinor,
          status,
        }),
      };
      if (existing && existing.status === status) return { session, event };
      const next: MockSession = {
        ...session,
        disputes: existing ? session.disputes.map((d) => (d.id === dispute.id ? dispute : d)) : [...session.disputes, dispute],
      };
      return {
        session: next,
        event,
        log: {
          action: 'mock_payment.disputed',
          summary: `Simulated dispute ${dispute.id} is ${status} for order ${session.orderNumber}.`,
        },
      };
    });
  });
}
