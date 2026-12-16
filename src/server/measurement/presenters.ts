/**
 * Presenter comparison (REQUIREMENTS H1, H3, H4, G4).
 *
 * Per presenter version: views, clicks, orders, media cost and contribution (sales − refunds −
 * fees − production of that presenter's videos). Fixed costs and labor are excluded. A small
 * gap between the top two calls for another comparison, and uneven attribution means the
 * comparison is reported on traffic only.
 *
 * P4/H3: a lead is only a presenter comparison when the two presenters' videos are comparable:
 * the same angles (script brief) for the same products (offer). Otherwise the lead is marked
 * `comparable: false` with the differences and is not announced.
 * H4: the decision states spend used and remaining for the period and proposes a comparable
 * follow-up (each compared presenter renders the same tour and worked example) when it fits the
 * remaining budget, else a hold.
 */
import type { EvidenceLabel } from '@/db/types';
import { formatMoney } from '@/lib/money';
import { getBudgetSummary, requireRole, type Ctx } from '@/server/core';
import { sumBucket } from './buckets';
import { compareLeaders, rateOf, sumKnown, weakestLabel, type Leaders } from './calc';
import { listPresenters } from '@/server/creative';
import { buildFunnel, trackedCohort } from './funnel';
import { loadMonth, resolvePeriod } from './month';

export interface PresenterFilters {
  period?: string | null;
  campaignId?: string | null;
  productId?: string | null;
}

export interface PresenterMoney {
  currency: string;
  salesMinor: number;
  refundsMinor: number;
  feesMinor: number;
  /** Production (media) cost of this presenter's videos. */
  mediaCostMinor: number;
  contributionMinor: number;
  evidence: EvidenceLabel;
}

export interface PresenterRow {
  /** Presenter version id, or `none` for videos without a presenter. */
  key: string;
  presenterId: string | null;
  name: string;
  version: string | null;
  creatives: number;
  views: number | null;
  clicks: number | null;
  sessions: number | null;
  orders: number | null;
  conversion: number | null;
  money: PresenterMoney[];
  labels: {
    views: EvidenceLabel;
    clicks: EvidenceLabel;
    orders: EvidenceLabel;
  };
}

/** H4: what the comparison allows next, against the period's budget. */
export interface PresenterDecision {
  currency: string;
  budgetApproved: boolean;
  /** Spend used this period: settled production plus model usage. */
  spentMinor: number;
  /** What can still be reserved this period. */
  remainingMinor: number;
  /** Estimated cost of a comparable follow-up: the same clips rendered by each compared presenter. */
  followUpCostMinor: number;
  followUpClips: number;
  action: 'follow_up' | 'hold';
  reason: string;
}

/** Clips per presenter in a comparable follow-up: the same product tour and worked example. */
export const FOLLOW_UP_CLIPS_PER_PRESENTER = 2;

export interface PresenterComparison {
  period: string;
  rows: PresenterRow[];
  /**
   * Per currency: the leader, the runner-up and whether the gap is narrow. `comparable` is false
   * when their videos differ (angles or products), with the differences: then there is no lead.
   */
  leaders: (Leaders & {
    currency: string;
    leaderName: string;
    runnerUpName: string;
    comparable: boolean;
    differences: string[];
  })[];
  decision: PresenterDecision;
  /** Orders are observable for some presenters and not for others (H3). */
  unevenAttribution: boolean;
  caveats: string[];
}

export const H1_CAVEATS = [
  'Contribution excludes fixed costs and labor.',
  'The platform chooses who sees each video, so organic comparisons are directional.',
  'A small gap between the top two calls for another comparison under matched offer, placement, length, time slots and brief.',
  'A lead is shown only when both presenters ran the same angles for the same products; placement, length and time slots are not checked here.',
  'Check repeat performance, refunds and incremental cost before moving spend.',
];

export async function presenterComparison(ctx: Ctx, filters: PresenterFilters = {}): Promise<PresenterComparison> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, filters.period);
  const month = await loadMonth(ctx, period);
  const funnel = await buildFunnel(ctx, month, filters.campaignId || null);
  const versions = new Map(
    (await listPresenters(ctx, { includeRetired: true })).flatMap((p) => p.versions.map((v) => [v.id, { id: v.id, presenterId: p.id, name: p.name, code: p.code, revisionNo: v.revisionNo }] as const)),
  );
  const inProduct = (campaignId: string) => !filters.productId || month.campaignById.get(campaignId)?.productId === filters.productId;

  const groups = new Map<string, typeof funnel.rows>();
  const productOf = (campaignId: string) => month.campaignById.get(campaignId)?.productId ?? campaignId;
  for (const row of funnel.rows) {
    if (!inProduct(row.campaignId)) continue;
    const key = row.presenterVersionId ?? 'none';
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const rows: PresenterRow[] = [...groups.entries()].map(([key, of]) => {
    const version = key === 'none' ? null : (versions.get(key) ?? null);
    const creativeIds = new Set(of.map((r) => r.creativeId));
    const money: PresenterMoney[] = month.buckets.flatMap((b) => {
      const postings = [...b.byCreative.entries()].filter(([id]) => creativeIds.has(id)).flatMap(([, p]) => p);
      if (postings.length === 0) return [];
      const sum = sumBucket(postings);
      return [
        {
          currency: b.currency,
          salesMinor: sum.salesMinor,
          refundsMinor: sum.refundsMinor,
          feesMinor: sum.feesMinor,
          mediaCostMinor: sum.productionMinor,
          contributionMinor: sum.netMinor,
          evidence: sum.label,
        },
      ];
    });
    const orders = sumKnown(of.map((r) => r.paid));
    // Conversion reads only the videos with tracked sessions (one eligible cohort, X3).
    const cohort = trackedCohort(of);
    const sessions = cohort.sessions;
    return {
      key,
      presenterId: version?.presenterId ?? null,
      name: version?.name ?? (key === 'none' ? 'No presenter' : 'Unknown presenter'),
      version: version ? `Revision ${String(version.revisionNo).padStart(2, '0')}` : null,
      creatives: of.length,
      views: sumKnown(of.map((r) => r.views)),
      clicks: sumKnown(of.map((r) => r.clicks)),
      sessions,
      orders,
      conversion: rateOf(cohort.paid, sessions),
      money,
      labels: {
        // The label of a sum is the weakest label among the rows that have a figure; a blank
        // row adds nothing to the sum and so does not make it "unknown".
        views: weakestLabel(of.filter((r) => r.views !== null).map((r) => r.labels.views)),
        clicks: weakestLabel(of.filter((r) => r.clicks !== null).map((r) => r.labels.clicks)),
        orders: weakestLabel(of.filter((r) => r.paid !== null).map((r) => r.labels.paid)),
      },
    };
  });
  rows.sort((a, b) => (b.money[0]?.contributionMinor ?? -Infinity) - (a.money[0]?.contributionMinor ?? -Infinity) || a.name.localeCompare(b.name));

  const currencies = [...new Set(rows.flatMap((r) => r.money.map((m) => m.currency)))];
  const leaders = currencies.flatMap((currency) => {
    const result = compareLeaders(
      rows.map((r) => ({
        key: r.key,
        contributionMinor: r.money.find((m) => m.currency === currency)?.contributionMinor ?? null,
      })),
    );
    if (!result) return [];
    const name = (key: string) => rows.find((r) => r.key === key)?.name ?? key;
    const differences = comparabilityGaps(groups.get(result.leaderKey) ?? [], groups.get(result.runnerUpKey) ?? [], productOf);
    return [
      {
        ...result,
        currency,
        leaderName: name(result.leaderKey),
        runnerUpName: name(result.runnerUpKey),
        comparable: differences.length === 0,
        differences,
      },
    ];
  });
  // The follow-up compares the top two presenters again, each on the same clips.
  const decision = await decide(ctx, period, 2 * FOLLOW_UP_CLIPS_PER_PRESENTER);
  const observed = rows.map((r) => r.orders !== null);
  return {
    period,
    rows,
    leaders,
    unevenAttribution: observed.some(Boolean) && observed.some((o) => !o),
    caveats: H1_CAVEATS,
    decision,
  };
}

const ANGLE_WORDS: Record<string, string> = { product_tour: 'product tour', worked_example: 'worked example', objection: 'objection', custom: 'custom' };

/** What keeps two presenters' videos from being a like-for-like comparison (P4, H3). */
function comparabilityGaps(
  a: { angle: string; campaignId: string }[],
  b: { angle: string; campaignId: string }[],
  productOf: (campaignId: string) => string,
): string[] {
  const set = (rows: { angle: string; campaignId: string }[], pick: (r: { angle: string; campaignId: string }) => string) =>
    [...new Set(rows.map(pick))].sort().join('|');
  const out: string[] = [];
  if (set(a, (r) => r.angle) !== set(b, (r) => r.angle)) {
    const words = (rows: typeof a) => [...new Set(rows.map((r) => ANGLE_WORDS[r.angle] ?? r.angle))].join(' and ');
    out.push(`different scripts (${words(a)} vs ${words(b)})`);
  }
  if (set(a, (r) => productOf(r.campaignId)) !== set(b, (r) => productOf(r.campaignId))) out.push('different products or offers');
  return out;
}

/** H4: spend used and remaining this period, and a comparable follow-up that fits it, or hold. */
async function decide(ctx: Ctx, period: string, clips: number): Promise<PresenterDecision> {
  const budget = await getBudgetSummary(ctx, period);
  const currency = budget?.currency ?? ctx.workspace.settings.currency;
  const followUpCostMinor = clips * ctx.workspace.settings.assumedClipCostMinor;
  const base = { currency, followUpCostMinor, followUpClips: clips };
  if (!budget) {
    return {
      ...base,
      budgetApproved: false,
      spentMinor: 0,
      remainingMinor: 0,
      action: 'hold',
      reason: 'No budget is approved for this month. Hold: approve a budget before any follow-up.',
    };
  }
  const spentMinor = budget.spentMinor + budget.aiMinor;
  const remainingMinor = budget.availableMinor;
  const fits = followUpCostMinor <= remainingMinor;
  const money = (minor: number) => formatMoney(minor, currency);
  return {
    ...base,
    budgetApproved: true,
    spentMinor,
    remainingMinor,
    action: fits ? 'follow_up' : 'hold',
    reason: fits
      ? `Request a comparable follow-up: ${clips} clips (the same tour and worked example per presenter), up to ${money(followUpCostMinor)} of the ${money(remainingMinor)} left.`
      : `Hold: a comparable follow-up of ${clips} clips needs up to ${money(followUpCostMinor)}, and only ${money(remainingMinor)} is left this month.`,
  };
}
