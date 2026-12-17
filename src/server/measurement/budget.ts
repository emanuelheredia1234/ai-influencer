/**
 * Budget view (REQUIREMENTS B1, B2, B4, B5, B6, B7, Q4).
 *
 * The month's operating limit with what is committed against it, the reservations behind it,
 * what the ceiling covers and what is listed separately, the monthly ledger and break-even.
 * The limit itself lives in core (approveBudget / reserveCost); this module only reads it.
 */
import type { EvidenceLabel } from '@/db/types';
import { formatMoney } from '@/lib/money';
import { formatPeriod, nextPeriod } from '@/lib/time';
import { getBudgetSummary, listReservations, requireRole, type BudgetSummary, type Ctx, type CostReservation } from '@/server/core';
import { monthlyLedger, salesSummary, type MonthlyLedger } from '@/server/commerce';
import { finishedRenderReservations, presenterCostBases } from '@/server/creative';
import { breakEven, budgetTiles, type BreakEven } from './calc';
import { resolvePeriod } from './month';

export interface CeilingLine {
  key: string;
  title: string;
  /** Amount this month (minor units, positive magnitude); null when the studio cannot know it. */
  amountMinor: number | null;
  note: string;
  evidence: EvidenceLabel;
}

/** How a settled amount is known (presenter-video design §12). */
export type CostBasisLabel = 'billed' | 'quoted' | 'modeled' | 'unbilled_estimate';

export interface ReservationView {
  id: string;
  purpose: string;
  status: CostReservation['status'];
  estimateMaxMinor: number;
  actualMinor: number | null;
  /** What it holds against the limit now: the estimate while active, the bill once settled, nothing once released. */
  committedMinor: number;
  provider: string | null;
  campaignId: string | null;
  creativeId: string | null;
  createdAt: Date;
  settledAt: Date | null;
  /**
   * For a realistic presenter step (generated still, clip, spoken line): billed by the provider,
   * its quote (Higgsfield reports no cost per request), modeled (simulator), or an unbilled
   * estimate (a lost answer or a result without a bill). Null for other work and until settled.
   */
  costBasis: CostBasisLabel | null;
}

/** One line of the month's settled realistic presenter costs, by how the amount is known. */
export interface PresenterCostLine {
  basis: CostBasisLabel;
  title: string;
  amountMinor: number;
  /** Settled steps behind it. */
  count: number;
  note: string;
}

const PRESENTER_COST_LINES: Record<CostBasisLabel, { title: string; note: string }> = {
  billed: { title: 'Billed by the provider', note: 'The cost each result reported (xAI).' },
  quoted: { title: 'At the quote', note: 'Higgsfield reports no cost per request: its estimate or published rate. Checked weekly against its usage analytics.' },
  modeled: { title: 'Modeled', note: 'Simulated presenter steps at the shadow price; nothing was paid.' },
  unbilled_estimate: { title: 'Unbilled estimate', note: 'A lost answer or a result without a bill: the quoted maximum is kept. Compare with the provider console.' },
};

export interface BudgetView {
  period: string;
  periodLabel: string;
  currency: string;
  budget: BudgetSummary | null;
  tiles: {
    capMinor: number;
    fixedMinor: number;
    /** Reserved + spent + model usage. */
    workMinor: number;
    uncommittedMinor: number;
    overMinor: number;
    /** Finished clips paid for this month (settled reservations with a bill). */
    /** Finished clips this month: settled video compositions (one per video), not the presenter steps inside them. */
    settledClips: number;
  } | null;
  reservations: ReservationView[];
  /**
   * The month's settled realistic presenter costs (part of Production), shown apart by how each
   * amount is known: billed, quoted, modeled and unbilled. Lines with nothing settled are left out.
   */
  presenterCosts: PresenterCostLine[];
  /** What the hard ceiling covers. */
  covered: CeilingLine[];
  /** What is shown separately so the owner knows the ceiling does not include it (B1). */
  separate: CeilingLine[];
  ledger: MonthlyLedger;
  breakEven:
    | (BreakEven & {
        priceEvidence: EvidenceLabel;
        feeEvidence: EvidenceLabel;
        basis: string;
      })
    | null;
  breakEvenMissing: string | null;
  next: {
    period: string;
    periodLabel: string;
    budget: BudgetSummary | null;
    suggestedCapMinor: number;
    suggestedFixedMinor: number;
  };
  rules: string[];
}

function reservationView(r: CostReservation, costBasis: CostBasisLabel | null): ReservationView {
  return {
    id: r.id,
    purpose: r.purpose,
    status: r.status,
    estimateMaxMinor: r.estimateMaxMinor,
    actualMinor: r.actualMinor,
    committedMinor: r.status === 'active' ? r.estimateMaxMinor : r.status === 'settled' ? (r.actualMinor ?? 0) : 0,
    provider: r.provider,
    campaignId: r.campaignId,
    creativeId: r.creativeId,
    createdAt: r.createdAt,
    settledAt: r.settledAt,
    costBasis: r.status === 'settled' ? costBasis : null,
  };
}

/** Settled presenter steps of the month, summed by cost basis (billed, quoted, modeled, unbilled). */
function presenterCostLines(reservations: readonly ReservationView[]): PresenterCostLine[] {
  const order: CostBasisLabel[] = ['billed', 'quoted', 'modeled', 'unbilled_estimate'];
  return order
    .map((basis) => {
      const settled = reservations.filter((r) => r.costBasis === basis);
      return { basis, ...PRESENTER_COST_LINES[basis], amountMinor: settled.reduce((sum, r) => sum + (r.actualMinor ?? 0), 0), count: settled.length };
    })
    .filter((line) => line.count > 0);
}

function lineOf(ledger: MonthlyLedger, currency: string, kind: string): { minor: number; label: EvidenceLabel } | null {
  const block = ledger.currencies.find((c) => c.currency === currency);
  const line = block?.lines.find((l) => l.kind === kind);
  return line ? { minor: Math.abs(line.amountMinor), label: line.label } : null;
}

/** The budget page of a month (default: the current month). */
export async function budgetView(ctx: Ctx, period?: string | null): Promise<BudgetView> {
  requireRole(ctx, 'viewer');
  const month = await resolvePeriod(ctx, period);
  const settings = ctx.workspace.settings;
  const budget = await getBudgetSummary(ctx, month);
  const rows = budget ? await listReservations(ctx, month) : [];
  const settledIds = rows.filter((r) => r.status === 'settled').map((r) => r.id);
  const bases = await presenterCostBases(ctx, settledIds);
  const finished = await finishedRenderReservations(ctx, settledIds);
  const reservations = rows.map((r) => reservationView(r, bases.get(r.id) ?? null));
  const ledger = await monthlyLedger(ctx, month);
  const currency = (budget?.currency ?? settings.currency).toUpperCase();
  const following = nextPeriod(month);
  const nextBudget = await getBudgetSummary(ctx, following);

  // Finished clips (B2/B3) are the settled reservations of video compositions (task key
  // `render:`): one per video, also when its composition costs nothing because it was made from
  // generated presenter clips. A realistic presenter's own steps (faces, keyframes, spoken lines,
  // clips) are reservations of their own, shown apart in the per-basis presenter lines.
  const settledClips = rows.filter((r) => r.status === 'settled' && r.taskKey.startsWith('render:') && ((r.actualMinor ?? 0) > 0 || finished.has(r.id))).length;
  const tiles = budget ? { ...budgetTiles(budget), settledClips } : null;

  const fees = lineOf(ledger, currency, 'processing_fee');
  const refunds = lineOf(ledger, currency, 'refund');
  const adSpend = lineOf(ledger, currency, 'ad_spend');
  const production = lineOf(ledger, currency, 'production');
  const shared = lineOf(ledger, currency, 'shared_tools');

  const covered: CeilingLine[] = [
    {
      key: 'fixed',
      title: 'Fixed tools',
      amountMinor: budget?.fixedMinor ?? null,
      note: 'Committed when the month is approved.',
      evidence: budget ? 'observed' : 'unknown',
    },
    {
      key: 'production',
      title: 'Production (clips, renders, voice)',
      amountMinor: budget ? budget.reservedMinor + budget.spentMinor : null,
      note: 'Reserved at its maximum before each job starts, then settled at the actual bill.',
      evidence: budget ? 'observed' : 'unknown',
    },
    {
      key: 'ai',
      title: 'Model usage',
      amountMinor: budget?.aiMinor ?? null,
      note: 'Recorded for every model call, rounded up to whole cents.',
      evidence: budget ? 'observed' : 'unknown',
    },
  ];
  const separate: CeilingLine[] = [
    {
      key: 'fees',
      title: 'Sales fees',
      amountMinor: fees?.minor ?? null,
      note: 'Charged by the payment provider on each paid order.',
      evidence: fees?.label ?? 'unknown',
    },
    {
      key: 'refunds',
      title: 'Refunds',
      amountMinor: refunds?.minor ?? null,
      note: 'Returned to buyers; recorded by refund ID.',
      evidence: refunds?.label ?? 'unknown',
    },
    {
      key: 'taxes',
      title: 'Taxes',
      amountMinor: null,
      note: 'Not tracked by the studio. Ask your accountant.',
      evidence: 'unknown',
    },
    {
      key: 'labor',
      title: 'Labor',
      amountMinor: null,
      note: 'Your time and any help you pay for are not recorded here.',
      evidence: 'unknown',
    },
    {
      key: 'ads',
      title: 'Ad spend',
      amountMinor: adSpend?.minor ?? (settings.noAds ? 0 : null),
      note: settings.noAds ? 'No ads in this workspace’s plan.' : 'Billed by the ad platform, outside this limit.',
      evidence: adSpend?.label ?? (settings.noAds ? 'observed' : 'unknown'),
    },
  ];

  // B5: price from this month's paid orders; fee is the workspace's assumed fee per order.
  const sales = await salesSummary(ctx, { period: month });
  const home = sales.byCurrency.find((f) => f.currency.toUpperCase() === currency);
  let breakEvenView: BudgetView['breakEven'] = null;
  let breakEvenMissing: string | null = null;
  const operatingMinor = budget ? budget.fixedMinor + budget.spentMinor + budget.aiMinor : shared || production ? (shared?.minor ?? 0) + (production?.minor ?? 0) : null;
  if (!home || home.paidOrders === 0) {
    breakEvenMissing = 'No paid orders this month, so the price per order is not observed yet.';
  } else if (operatingMinor === null) {
    breakEvenMissing = 'No operating costs are recorded for this month.';
  } else {
    const priceMinor = Math.round(home.grossMinor / home.paidOrders);
    breakEvenView = {
      ...breakEven({
        priceMinor,
        feeMinor: settings.assumedFeeMinorPerOrder,
        operatingMinor,
      }),
      priceEvidence: 'observed',
      feeEvidence: 'modeled',
      basis: `Average paid price ${formatMoney(priceMinor, currency)} less the assumed ${formatMoney(settings.assumedFeeMinorPerOrder, currency)} fee per order; operating costs are fixed tools plus production and model usage this month.`,
    };
  }

  return {
    period: month,
    periodLabel: formatPeriod(month),
    currency,
    budget,
    tiles,
    reservations,
    presenterCosts: presenterCostLines(reservations),
    covered,
    separate,
    ledger,
    breakEven: breakEvenView,
    breakEvenMissing,
    next: {
      period: following,
      periodLabel: formatPeriod(following),
      budget: nextBudget,
      suggestedCapMinor: budget?.capMinor ?? settings.monthlyCapMinor,
      suggestedFixedMinor: budget?.fixedMinor ?? settings.sharedToolsMinorPerMonth,
    },
    rules: [
      'A job that costs money reserves its maximum cost before it starts, counting every other active reservation.',
      'Each reservation is settled against the actual bill. New paid work is held if a quote or a bill is missing.',
      'Keep the uncommitted amount free: start with screen captures, captions and cleared sound; save avatar or generative footage for tests with a specific purpose.',
      'A future month has no budget until the owner approves one.',
    ],
  };
}
