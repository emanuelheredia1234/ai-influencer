/**
 * Pure derivation of the payment state from whatever facts the provider reports. The function
 * is order-independent: facts can arrive in any order, any number of times, and the result is
 * the same. A refund or a dispute proves that money was captured, so a refund seen before the
 * payment still yields `paid` (REQUIREMENTS O7), and a later payment fact never erases a refund.
 */
import type { PaymentStatus, ProviderDispute, ProviderPaymentState, ProviderRefund, RefundStatus } from './types';

export interface PaymentFacts {
  /** Fallback currency when neither the intent nor the session reports one. */
  currency: string;
  livemode: boolean;
  session?: {
    status: 'open' | 'complete' | 'expired' | null;
    paymentStatus: 'paid' | 'unpaid' | 'no_payment_required' | null;
    amountTotalMinor: number | null;
    currency?: string | null;
    customerEmail?: string | null;
  } | null;
  intent?: {
    id: string;
    /** Stripe PaymentIntent status vocabulary. Unknown values are treated as "open". */
    status: string;
    amountMinor: number;
    currency: string;
    /** A payment attempt was declined (last_payment_error present). */
    hasPaymentError: boolean;
  } | null;
  charge?: {
    id: string;
    paid: boolean;
    status?: string | null;
    createdAt?: Date | null;
  } | null;
  balance?: { feeMinor: number; netMinor: number } | null;
  /** May contain the same refund several times (list + event); merged by id. */
  refunds: { id: string; amountMinor: number; status: string | null; createdAt: Date; reason?: string | null }[];
  disputes: { id: string; amountMinor: number; status: string; reason?: string | null; createdAt: Date }[];
  /** When the provider states it directly (the mock does). */
  paidAt?: Date | null;
  customerEmail?: string | null;
}

/** Refunds that mean money left (or is leaving) the account. */
const MONEY_OUT: ReadonlySet<RefundStatus> = new Set(['pending', 'succeeded']);

export function normalizeRefundStatus(status: string | null | undefined): RefundStatus {
  switch (status) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    default:
      // pending, requires_action, null and unknown values: not final yet.
      return 'pending';
  }
}

/** Later lifecycle stages win when the same refund is reported twice with different statuses. */
const REFUND_RANK: Record<RefundStatus, number> = { pending: 0, succeeded: 1, failed: 2, canceled: 2 };

/**
 * Stripe's dispute lifecycle: an inquiry (warning_*) may become a dispute; a dispute waits for
 * evidence, is reviewed, and closes. A later stage wins; unknown words rank lowest.
 */
const DISPUTE_RANK: Record<string, number> = {
  warning_needs_response: 1,
  warning_under_review: 2,
  needs_response: 3,
  under_review: 4,
  warning_closed: 5,
  won: 5,
  lost: 5,
  prevented: 5,
};

function disputeRank(status: string): number {
  return DISPUTE_RANK[status] ?? 0;
}

/** Total order on two facts about one object, used only to break rank ties deterministically. */
function tieBreak(a: { status: string; amountMinor: number; createdAt: Date; reason?: string }, b: typeof a): number {
  return (
    a.status.localeCompare(b.status) ||
    a.amountMinor - b.amountMinor ||
    a.createdAt.getTime() - b.createdAt.getTime() ||
    (a.reason ?? '').localeCompare(b.reason ?? '')
  );
}

function mergeRefunds(rows: PaymentFacts['refunds']): ProviderRefund[] {
  const byId = new Map<string, ProviderRefund>();
  for (const row of rows) {
    const next: ProviderRefund = {
      providerRefundId: row.id,
      amountMinor: row.amountMinor,
      status: normalizeRefundStatus(row.status),
      createdAt: row.createdAt,
      ...(row.reason ? { reason: row.reason } : {}),
    };
    const seen = byId.get(row.id);
    if (!seen || (REFUND_RANK[next.status] - REFUND_RANK[seen.status] || tieBreak(next, seen)) > 0) byId.set(row.id, next);
  }
  return [...byId.values()].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.providerRefundId.localeCompare(b.providerRefundId),
  );
}

function mergeDisputes(rows: PaymentFacts['disputes']): ProviderDispute[] {
  const byId = new Map<string, ProviderDispute>();
  for (const row of rows) {
    const next: ProviderDispute = {
      providerDisputeId: row.id,
      amountMinor: row.amountMinor,
      status: row.status,
      createdAt: row.createdAt,
      ...(row.reason ? { reason: row.reason } : {}),
    };
    const seen = byId.get(row.id);
    // The furthest lifecycle stage wins, whatever order the facts arrive in: a closed dispute
    // never reopens from an older fact.
    if (!seen || (disputeRank(next.status) - disputeRank(seen.status) || tieBreak(next, seen)) > 0) byId.set(row.id, next);
  }
  return [...byId.values()].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.providerDisputeId.localeCompare(b.providerDisputeId),
  );
}

export function deriveState(facts: PaymentFacts): ProviderPaymentState {
  const refunds = mergeRefunds(facts.refunds);
  const disputes = mergeDisputes(facts.disputes);
  const intent = facts.intent ?? null;
  const session = facts.session ?? null;
  const charge = facts.charge ?? null;

  const capturedEvidence =
    intent?.status === 'succeeded' ||
    (charge !== null && charge.paid && charge.status !== 'failed') ||
    session?.paymentStatus === 'paid' ||
    session?.paymentStatus === 'no_payment_required' ||
    refunds.some((r) => MONEY_OUT.has(r.status) || r.status === 'failed') ||
    disputes.length > 0 ||
    Boolean(facts.paidAt);

  let status: PaymentStatus;
  if (capturedEvidence) status = 'paid';
  else if (session?.status === 'expired') status = 'expired';
  else if (intent?.status === 'canceled') status = 'cancelled';
  else if (
    intent?.status === 'processing' ||
    intent?.status === 'requires_capture' ||
    (session?.status === 'complete' && session.paymentStatus === 'unpaid')
  )
    status = 'processing';
  else if ((intent?.status === 'requires_payment_method' && intent.hasPaymentError) || charge?.status === 'failed') status = 'failed';
  else status = 'open';

  const amountMinor = intent?.amountMinor ?? session?.amountTotalMinor ?? 0;
  const currency = (intent?.currency ?? session?.currency ?? facts.currency).toUpperCase();
  const paidAt = status === 'paid' ? (facts.paidAt ?? charge?.createdAt ?? undefined) : undefined;
  const email = facts.customerEmail ?? session?.customerEmail ?? undefined;

  return {
    status,
    amountMinor,
    currency,
    ...(paidAt ? { paidAt } : {}),
    ...(intent ? { paymentIntentId: intent.id } : {}),
    ...(charge ? { chargeId: charge.id } : {}),
    feeMinor: facts.balance ? facts.balance.feeMinor : null,
    netMinor: facts.balance ? facts.balance.netMinor : null,
    refunds,
    disputes,
    ...(email ? { customerEmail: email } : {}),
    livemode: facts.livemode,
  };
}

export interface RefundSummary {
  /** Refunds that completed. This is what reduces the order value (REQUIREMENTS O5). */
  succeededMinor: number;
  /** Refunds in flight; not yet final. */
  pendingMinor: number;
  fullyRefunded: boolean;
}

/** Totals per refund status, capped at the paid amount. */
export function summarizeRefunds(state: Pick<ProviderPaymentState, 'amountMinor' | 'refunds' | 'status'>): RefundSummary {
  const paid = state.status === 'paid' ? state.amountMinor : 0;
  const sum = (s: RefundStatus) => state.refunds.filter((r) => r.status === s).reduce((t, r) => t + r.amountMinor, 0);
  const succeededMinor = Math.min(paid, sum('succeeded'));
  const pendingMinor = Math.min(paid - succeededMinor, sum('pending'));
  return { succeededMinor, pendingMinor, fullyRefunded: paid > 0 && succeededMinor >= paid };
}
