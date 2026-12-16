/**
 * Pure arithmetic of the measurement domain (REQUIREMENTS M1–M5, B2, B4, B5, X1, X3, H1).
 *
 * No database, no clock, no context: every function takes plain numbers and returns plain
 * numbers, so each figure on the dashboard can be reproduced from its inputs in a unit test.
 * Money is integer minor units of ONE currency; callers group by currency before calling.
 * A value that cannot be computed is `null` (rendered as "—"), never 0.
 */
import { compareArms } from '@/server/traffic';
import type { EvidenceLabel } from '@/db/types';

/* ───────────── basics ───────────── */

/** `numerator / denominator`, or null when either is unknown or the denominator is not positive. */
export function rateOf(numerator: number | null | undefined, denominator: number | null | undefined): number | null {
  if (numerator === null || numerator === undefined || denominator === null || denominator === undefined) return null;
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return numerator / denominator;
}

/** Sum of the known values; null when none is known (a column of blanks stays blank). */
export function sumKnown(values: (number | null | undefined)[]): number | null {
  let total: number | null = null;
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    total = (total ?? 0) + value;
  }
  return total;
}

/** True when some, but not all, values are unknown: the total is a lower bound. */
export function isPartial(values: (number | null | undefined)[]): boolean {
  const known = values.filter((v) => v !== null && v !== undefined).length;
  return known > 0 && known < values.length;
}

const LABEL_RANK: Record<EvidenceLabel, number> = {
  observed: 0,
  self_reported: 1,
  modeled: 2,
  unknown: 3,
};

/** The weakest evidence among several: unknown beats modeled beats self-reported beats observed. */
export function weakestLabel(labels: EvidenceLabel[], fallback: EvidenceLabel = 'unknown'): EvidenceLabel {
  if (labels.length === 0) return fallback;
  return labels.reduce((a, b) => (LABEL_RANK[b] > LABEL_RANK[a] ? b : a));
}

/** Integer division rounded up, for "orders needed". */
function ceilDiv(a: number, b: number): number {
  return Math.ceil(a / b);
}

/* ───────────── contribution ───────────── */

/** Amounts as positive magnitudes, in minor units of one currency. */
export interface ContributionParts {
  salesMinor: number;
  refundsMinor: number;
  feesMinor: number;
  productionMinor: number;
}

/** Contribution before shared expenses: sales − refunds − fees − production (M5). */
export function contributionOf(parts: ContributionParts): number {
  return parts.salesMinor - parts.refundsMinor - parts.feesMinor - parts.productionMinor;
}

/** One ledger posting, signed as stored: revenue positive, costs and refunds negative. */
export interface LedgerPosting {
  kind: string;
  amountMinor: number;
  label: EvidenceLabel;
}

/** Positive magnitudes of a set of postings, split the way the dashboard explains them. */
export function partsOfPostings(postings: LedgerPosting[]): ContributionParts & { otherMinor: number; netMinor: number } {
  let salesMinor = 0;
  let refundsMinor = 0;
  let feesMinor = 0;
  let productionMinor = 0;
  let otherMinor = 0;
  for (const p of postings) {
    switch (p.kind) {
      case 'sale':
      case 'commission':
        salesMinor += p.amountMinor;
        break;
      case 'refund':
      case 'commission_reversal':
        refundsMinor -= p.amountMinor;
        break;
      case 'processing_fee':
        feesMinor -= p.amountMinor;
        break;
      case 'production':
        productionMinor -= p.amountMinor;
        break;
      default:
        otherMinor += p.amountMinor;
    }
  }
  const netMinor = postings.reduce((t, p) => t + p.amountMinor, 0);
  return {
    salesMinor,
    refundsMinor,
    feesMinor,
    productionMinor,
    otherMinor,
    netMinor,
  };
}

/* ───────────── "What the chart excludes" (M3) ───────────── */

export interface ExclusionInputs {
  /** Contribution before shared expenses of each approach shown in the bars. */
  approaches: { key: string; contributionMinor: number }[];
  /** Paid orders with no supported source link: sales − refunds − fees. */
  unlinkedMinor: number;
  /** Orders credited to a shared profile link (campaign, not one video). */
  profileMinor: number;
  /** Production not tied to a creative (signed, ≤ 0). */
  unassignedProductionMinor: number;
  /** Shared operating tools, subtracted once (signed, ≤ 0). */
  sharedMinor: number;
  /** Any other listed posting (commission without an order, ad spend, adjustments; signed). */
  otherMinor: number;
}

export interface Reconciliation {
  approachesMinor: number;
  headlineMinor: number;
  lines: {
    key: 'approaches' | 'unlinked' | 'profile' | 'unassigned_production' | 'shared' | 'other';
    amountMinor: number;
  }[];
}

/**
 * Per-approach contribution + unlinked contribution + profile-credited contribution
 * + unassigned production − shared − other = headline. Exact in integers.
 */
export function reconcileToHeadline(input: ExclusionInputs): Reconciliation {
  const approachesMinor = input.approaches.reduce((t, a) => t + a.contributionMinor, 0);
  const lines: Reconciliation['lines'] = [
    { key: 'approaches', amountMinor: approachesMinor },
    { key: 'unlinked', amountMinor: input.unlinkedMinor },
    { key: 'profile', amountMinor: input.profileMinor },
    {
      key: 'unassigned_production',
      amountMinor: input.unassignedProductionMinor,
    },
    { key: 'shared', amountMinor: input.sharedMinor },
    { key: 'other', amountMinor: input.otherMinor },
  ];
  return {
    approachesMinor,
    headlineMinor: lines.reduce((t, l) => t + l.amountMinor, 0),
    lines,
  };
}

/* ───────────── headline tiles (M1) ───────────── */

export interface LinkedShare {
  linked: number;
  paid: number;
  /** null with no paid orders. */
  share: number | null;
  /** "16 of 18" */
  detail: string;
}

export function linkedShare(linked: number, paid: number): LinkedShare {
  return {
    linked,
    paid,
    share: rateOf(linked, paid),
    detail: `${linked} of ${paid}`,
  };
}

/** A share as a percentage with one decimal, trimmed: 0.8889 → "88.9%", 0.04 → "4%". */
export function percentText(value: number | null, decimals = 1): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(decimals).replace(/\.?0+$/, '')}%`;
}

/* ───────────── budget and ledger (B2, B5) ───────────── */

export interface BudgetTilesInput {
  capMinor: number;
  fixedMinor: number;
  reservedMinor: number;
  spentMinor: number;
  aiMinor: number;
}

/** B2: cap, fixed tools, committed to work (reserved + spent + model usage), uncommitted. */
export function budgetTiles(b: BudgetTilesInput): {
  capMinor: number;
  fixedMinor: number;
  workMinor: number;
  uncommittedMinor: number;
  overMinor: number;
} {
  const workMinor = b.reservedMinor + b.spentMinor + b.aiMinor;
  const left = b.capMinor - b.fixedMinor - workMinor;
  return {
    capMinor: b.capMinor,
    fixedMinor: b.fixedMinor,
    workMinor,
    uncommittedMinor: Math.max(0, left),
    overMinor: Math.max(0, -left),
  };
}

export interface BreakEven {
  priceMinor: number;
  feeMinor: number;
  /** Price minus the assumed fee: what one kept order contributes. */
  marginPerOrderMinor: number;
  operatingMinor: number;
  /** Paid orders needed to cover operating costs. */
  ordersNeeded: number | null;
  /** Operating costs plus the price of one fully refunded order. */
  withRefundTargetMinor: number;
  /** Gross orders needed when one of them is fully refunded (its fee is still paid). */
  ordersNeededWithOneRefund: number | null;
}

/**
 * B5: margin per order after the assumed fee; orders to cover operating costs; and with one
 * full refund (the refunded order still pays its fee, so the target grows by the price).
 * $12, $0.65, $60 → $11.35, 6 orders; with one refund $72 → 7 gross orders.
 */
export function breakEven(input: { priceMinor: number; feeMinor: number; operatingMinor: number }): BreakEven {
  const margin = input.priceMinor - input.feeMinor;
  const withRefund = input.operatingMinor + input.priceMinor;
  return {
    priceMinor: input.priceMinor,
    feeMinor: input.feeMinor,
    marginPerOrderMinor: margin,
    operatingMinor: input.operatingMinor,
    ordersNeeded: margin > 0 ? ceilDiv(input.operatingMinor, margin) : null,
    withRefundTargetMinor: withRefund,
    ordersNeededWithOneRefund: margin > 0 ? ceilDiv(withRefund, margin) : null,
  };
}

/* ───────────── X3 readings ───────────── */

export interface CohortReadings {
  /** Gross revenue of the cohort's linked orders per measured session. Minor units (fractional). */
  revenuePerSessionMinor: number | null;
  revenuePerVisitorMinor: number | null;
  /** Checkout starts that did not end in a purchase, as a share of starts. */
  abandonment: number | null;
  startsWithoutPurchase: number | null;
}

/**
 * X3 on one eligible cohort: 16 linked orders × $12 = $192 ÷ 400 sessions = $0.48;
 * ÷ 360 visitors = $0.53; 50 starts, 34 without a purchase = 68% abandonment.
 */
export function cohortReadings(input: { linkedOrders: number; grossMinor: number; sessions: number | null; visitors: number | null; starts: number | null }): CohortReadings {
  const startsWithoutPurchase = input.starts === null ? null : Math.max(0, input.starts - input.linkedOrders);
  return {
    revenuePerSessionMinor: rateOf(input.grossMinor, input.sessions),
    revenuePerVisitorMinor: rateOf(input.grossMinor, input.visitors),
    abandonment: rateOf(startsWithoutPurchase, input.starts),
    startsWithoutPurchase,
  };
}

/** A fractional amount in minor units rounded to whole minor units (half away from zero). */
export function roundMinor(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.sign(value) * Math.round(Math.abs(value));
}

/* ───────────── presenter comparison (H1) ───────────── */

/** H1 contribution: orders × (price − fee) − refunds − media cost. Fixed costs and labor are excluded. */
export function presenterContribution(input: { orders: number; priceMinor: number; feeMinor: number; mediaCostMinor: number; refundedMinor?: number }): number {
  return input.orders * (input.priceMinor - input.feeMinor) - (input.refundedMinor ?? 0) - input.mediaCostMinor;
}

export interface Leaders {
  leaderKey: string;
  runnerUpKey: string;
  gapMinor: number;
  /** The gap is small relative to the leader: another comparison is needed before deciding. */
  narrow: boolean;
}

/** Share of the leader's contribution under which a gap counts as narrow (H1: $12.45 of $213.35). */
export const NARROW_GAP_SHARE = 0.1;

/** The top two by contribution and whether the gap between them is too small to decide on. */
export function compareLeaders(rows: { key: string; contributionMinor: number | null }[]): Leaders | null {
  const known = rows.filter((r): r is { key: string; contributionMinor: number } => r.contributionMinor !== null);
  if (known.length < 2) return null;
  const sorted = [...known].sort((a, b) => b.contributionMinor - a.contributionMinor || a.key.localeCompare(b.key));
  const [leader, runner] = sorted as [(typeof sorted)[number], (typeof sorted)[number]];
  const gap = leader.contributionMinor - runner.contributionMinor;
  const narrow = leader.contributionMinor <= 0 || gap < Math.abs(leader.contributionMinor) * NARROW_GAP_SHARE;
  return {
    leaderKey: leader.key,
    runnerUpKey: runner.key,
    gapMinor: gap,
    narrow,
  };
}

/* ───────────── X1 diagnostics ───────────── */

export type StepKey = 'views_clicks' | 'clicks_sessions' | 'sessions_starts' | 'starts_paid' | 'sales_margin';

export interface StepDefinition {
  key: StepKey;
  observation: string;
  firstCheck: string;
  nextTest: string;
  /** Below this rate the step counts as broken. */
  threshold: number;
  /** Fewer than this many at the top of the step: too little to judge. */
  minVolume: number;
  ratioLabel: string;
  salesBased: boolean;
}

/** The X1 table, with the pilot's working thresholds (modeled; adjust with experience). */
export const X1_STEPS: readonly StepDefinition[] = [
  {
    key: 'views_clicks',
    observation: 'Views, few clicks',
    firstCheck: 'The promised link is available and clickable',
    nextTest: 'Show a clear sample and one call to action',
    threshold: 0.005,
    minVolume: 1000,
    ratioLabel: 'clicks per view',
    salesBased: false,
  },
  {
    key: 'clicks_sessions',
    observation: 'Clicks, few sessions',
    firstCheck: 'Final URL, loading time, previews, device and consent coverage',
    nextTest: 'Fix the path before changing the offer',
    threshold: 0.6,
    minVolume: 20,
    ratioLabel: 'sessions per click',
    salesBased: false,
  },
  {
    key: 'sessions_starts',
    observation: 'Sessions, few starts',
    firstCheck: 'Scroll depth and sample clicks by device; returning visits where observable',
    nextTest: 'Move the real preview above the first purchase button',
    threshold: 0.05,
    minVolume: 20,
    ratioLabel: 'checkout starts per session',
    salesBased: false,
  },
  {
    key: 'starts_paid',
    observation: 'Starts, few purchases',
    firstCheck: 'Delayed payments, errors and unexpected charges',
    nextTest: 'Explain price and delivery earlier',
    threshold: 0.2,
    minVolume: 10,
    ratioLabel: 'paid orders per checkout start',
    salesBased: true,
  },
  {
    key: 'sales_margin',
    observation: 'Sales, weak margin',
    firstCheck: 'Reconcile refunds, production costs and partner fees',
    nextTest: 'Test cheaper assets or request a pricing review',
    threshold: 0.3,
    minVolume: 1,
    ratioLabel: 'contribution per gross sales',
    salesBased: true,
  },
];

export type StepState = 'ok' | 'weak' | 'too_few' | 'unknown' | 'not_observed';

export interface StepReading extends StepDefinition {
  rate: number | null;
  state: StepState;
}

export interface FunnelForDiagnosis {
  views: number | null;
  clicks: number | null;
  /**
   * Clicks of the rows that can have sessions (a first-party destination). When given, the
   * clicks-to-sessions step uses it, so clicks on external-only links never read as lost sessions.
   */
  sessionClicks?: number | null;
  sessions: number | null;
  starts: number | null;
  paid: number | null;
  /** Gross sales and contribution before shared expenses of the same rows. */
  grossMinor: number | null;
  contributionMinor: number | null;
}

/**
 * Read the X1 table against a funnel and name the earliest broken step. With
 * `salesObservable = false` (order feed missing or quiet) the sales-based steps are not judged.
 */
export function diagnoseFunnel(funnel: FunnelForDiagnosis, opts: { salesObservable: boolean }): { steps: StepReading[]; earliest: StepReading | null } {
  const pairs: Record<StepKey, [number | null, number | null]> = {
    views_clicks: [funnel.clicks, funnel.views],
    clicks_sessions: [funnel.sessions, funnel.sessionClicks === undefined ? funnel.clicks : funnel.sessionClicks],
    sessions_starts: [funnel.starts, funnel.sessions],
    starts_paid: [funnel.paid, funnel.starts],
    sales_margin: [funnel.contributionMinor, funnel.grossMinor],
  };
  const steps = X1_STEPS.map((def): StepReading => {
    const [num, den] = pairs[def.key];
    if (def.salesBased && !opts.salesObservable) return { ...def, rate: null, state: 'not_observed' };
    const rate = rateOf(num, den);
    if (rate === null) return { ...def, rate: null, state: 'unknown' };
    if ((den ?? 0) < def.minVolume) return { ...def, rate, state: 'too_few' };
    return { ...def, rate, state: rate < def.threshold ? 'weak' : 'ok' };
  });
  return { steps, earliest: steps.find((s) => s.state === 'weak') ?? null };
}

/* ───────────── approach comparison (M4) ───────────── */

export interface ApproachEvidence {
  key: string;
  label: string;
  sessions: number | null;
  paid: number;
  contributionMinor: number;
}

export interface ApproachVerdict {
  better: ApproachEvidence;
  other: ApproachEvidence;
  /** Conversion per tracked session of each, and the 95% interval on the difference. */
  betterRate: number | null;
  otherRate: number | null;
  ci95: [number, number] | null;
  /** True when the interval on the conversion difference includes zero, or orders are few. */
  couldBeChance: boolean;
  totalOrders: number;
}

/** Below this many linked orders in the comparison, any difference is treated as unproven. */
export const MIN_ORDERS_TO_EXPAND = 30;

/** Which approach earned more before shared expenses, and how sure the numbers allow us to be. */
export function compareApproaches(rows: ApproachEvidence[]): ApproachVerdict | null {
  const usable = rows.filter((r) => r.sessions !== null && r.sessions > 0);
  if (usable.length < 2) return null;
  const sorted = [...usable].sort((a, b) => b.contributionMinor - a.contributionMinor || a.key.localeCompare(b.key));
  const better = sorted[0]!;
  const other = sorted[1]!;
  const cmp = compareArms({ exposures: other.sessions!, orders: other.paid }, { exposures: better.sessions!, orders: better.paid });
  const totalOrders = better.paid + other.paid;
  const includesZero = cmp.ci95[0] <= 0 && cmp.ci95[1] >= 0;
  return {
    better,
    other,
    betterRate: rateOf(better.paid, better.sessions),
    otherRate: rateOf(other.paid, other.sessions),
    ci95: cmp.ci95,
    couldBeChance: includesZero || totalOrders < MIN_ORDERS_TO_EXPAND,
    totalOrders,
  };
}
