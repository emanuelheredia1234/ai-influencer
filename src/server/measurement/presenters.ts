/**
 * Presenter comparison (REQUIREMENTS H1, H3, H4, G4).
 *
 * Per presenter version: views, clicks, orders, media cost and contribution (sales − refunds −
 * fees − production of that presenter's videos). Fixed costs and labor are excluded. A small
 * gap between the top two calls for another comparison, and uneven attribution means the
 * comparison is reported on traffic only.
 */
import type { EvidenceLabel } from '@/db/types';
import { requireRole, type Ctx } from '@/server/core';
import { sumBucket } from './buckets';
import { compareLeaders, rateOf, sumKnown, weakestLabel, type Leaders } from './calc';
import { readPresenterVersions } from './external-reads';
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

export interface PresenterComparison {
  period: string;
  rows: PresenterRow[];
  /** Per currency: the leader, the runner-up and whether the gap is narrow. */
  leaders: (Leaders & {
    currency: string;
    leaderName: string;
    runnerUpName: string;
  })[];
  /** Orders are observable for some presenters and not for others (H3). */
  unevenAttribution: boolean;
  caveats: string[];
}

export const H1_CAVEATS = [
  'Contribution excludes fixed costs and labor.',
  'The platform chooses who sees each video, so organic comparisons are directional.',
  'A small gap between the top two calls for another comparison under matched offer, placement, length, time slots and brief.',
  'Check repeat performance, refunds and incremental cost before moving spend.',
];

export async function presenterComparison(ctx: Ctx, filters: PresenterFilters = {}): Promise<PresenterComparison> {
  requireRole(ctx, 'viewer');
  const period = resolvePeriod(ctx, filters.period);
  const month = await loadMonth(ctx, period);
  const funnel = await buildFunnel(ctx, month, filters.campaignId || null);
  const versions = new Map((await readPresenterVersions(ctx)).map((v) => [v.id, v]));
  const inProduct = (campaignId: string) => !filters.productId || month.campaignById.get(campaignId)?.productId === filters.productId;

  const groups = new Map<string, typeof funnel.rows>();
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
    return [
      {
        ...result,
        currency,
        leaderName: name(result.leaderKey),
        runnerUpName: name(result.runnerUpKey),
      },
    ];
  });
  const observed = rows.map((r) => r.orders !== null);
  return {
    period,
    rows,
    leaders,
    unevenAttribution: observed.some(Boolean) && observed.some((o) => !o),
    caveats: H1_CAVEATS,
  };
}
