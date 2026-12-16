/**
 * Revenue dashboard (REQUIREMENTS M1, M3, M5, A6, L5).
 *
 * Headline tiles per currency: contribution after listed costs (the ledger), paid orders, full
 * refunds and the share of orders linked to a tracked source. Contribution per approach before
 * shared expenses, conversion per tracked session, and "What the chart excludes", which
 * reconciles exactly: per-approach contribution + unlinked + profile-credited + unassigned
 * production − shared − other = headline. Currencies are never summed together.
 */
import type { CreativeAngle, EvidenceLabel } from '@/db/types';
import { requireRole, type Ctx } from '@/server/core';
import { orderFeedHealth, salesSummary, type FeedHealth } from '@/server/commerce';
import { sumBucket, type MoneyBucket } from './buckets';
import { linkedShare, rateOf, reconcileToHeadline, weakestLabel, type ContributionParts, type LinkedShare } from './calc';
import { buildFunnel, trackedCohort, type FunnelTable } from './funnel';
import { loadMonth, resolvePeriod, type Month } from './month';

export const APPROACH_LABELS: Record<CreativeAngle, string> = {
  product_tour: 'Product tour',
  worked_example: 'Worked example',
  objection: 'Objection answered',
  custom: 'Other approach',
};

const APPROACH_ORDER: CreativeAngle[] = ['product_tour', 'worked_example', 'objection', 'custom'];

export interface ApproachBar extends ContributionParts {
  angle: CreativeAngle;
  label: string;
  /** Contribution before shared expenses. */
  contributionMinor: number;
  /** Paid orders credited to this approach's videos (in this currency). */
  orders: number;
  creatives: number;
  evidence: EvidenceLabel;
}

export interface ExcludedLine {
  key: 'unlinked' | 'profile' | 'unassigned_production' | 'shared' | 'other';
  title: string;
  /** Signed: what this line adds to (or takes from) the bars to reach the headline. */
  amountMinor: number;
  note: string;
  evidence: EvidenceLabel;
}

export interface CurrencyDashboard {
  currency: string;
  /** Contribution after listed costs: every ledger posting of the month in this currency. */
  contributionMinor: number | null;
  contributionEvidence: EvidenceLabel;
  paidOrders: number | null;
  fullRefunds: number | null;
  linked: LinkedShare | null;
  salesEvidence: EvidenceLabel;
  approaches: ApproachBar[];
  excludes: {
    approachesMinor: number;
    lines: ExcludedLine[];
    headlineMinor: number;
    /** Always true: the bars plus the lines equal the ledger total. Kept as a check. */
    reconciles: boolean;
    unlinkedOrders: number;
  };
}

export interface ConversionRow {
  key: CreativeAngle | 'total';
  label: string;
  sessions: number | null;
  paid: number | null;
  conversion: number | null;
  evidence: EvidenceLabel;
}

export interface Dashboard {
  period: string;
  currencies: CurrencyDashboard[];
  conversion: ConversionRow[];
  funnel: FunnelTable;
  feed: Pick<FeedHealth, 'status' | 'reason' | 'salesRecommendationsAllowed' | 'source'>;
  /** Test-mode payments of the month, left out of every figure (no money moved). */
  testOrders: number;
  note: string;
}

function approachBars(month: Month, buckets: Month['buckets'][number]): ApproachBar[] {
  const byAngle = new Map<CreativeAngle, { bucket: MoneyBucket; creatives: number }>();
  const postingsByAngle = new Map<CreativeAngle, Parameters<typeof sumBucket>[0]>();
  const creativesByAngle = new Map<CreativeAngle, number>();
  for (const [creativeId, postings] of buckets.byCreative) {
    const angle = month.creativeById.get(creativeId)?.angle ?? 'custom';
    postingsByAngle.set(angle, [...(postingsByAngle.get(angle) ?? []), ...postings]);
    creativesByAngle.set(angle, (creativesByAngle.get(angle) ?? 0) + 1);
  }
  for (const [angle, postings] of postingsByAngle)
    byAngle.set(angle, {
      bucket: sumBucket(postings),
      creatives: creativesByAngle.get(angle) ?? 0,
    });
  return APPROACH_ORDER.flatMap((angle) => {
    const entry = byAngle.get(angle);
    if (!entry) return [];
    const b = entry.bucket;
    return [
      {
        angle,
        label: APPROACH_LABELS[angle],
        salesMinor: b.salesMinor,
        refundsMinor: b.refundsMinor,
        feesMinor: b.feesMinor,
        productionMinor: b.productionMinor,
        contributionMinor: b.netMinor,
        orders: b.saleOrders,
        creatives: entry.creatives,
        evidence: b.label,
      },
    ];
  });
}

/** Dashboard of one currency, from a loaded month. Pure apart from its inputs. */
export function currencyDashboard(
  month: Month,
  buckets: Month['buckets'][number],
  sales: {
    paidOrders: number;
    fullRefunds: number;
    linkedOrders: number;
  } | null,
  salesObservable: boolean,
): CurrencyDashboard {
  const approaches = approachBars(month, buckets);
  const unlinked = sumBucket(buckets.unlinked);
  const profile = sumBucket(buckets.profile);
  const unassigned = sumBucket(buckets.unassignedProduction);
  const shared = sumBucket(buckets.shared);
  const other = sumBucket(buckets.other);
  const all = sumBucket(buckets.all);
  const rec = reconcileToHeadline({
    approaches: approaches.map((a) => ({
      key: a.angle,
      contributionMinor: a.contributionMinor,
    })),
    unlinkedMinor: unlinked.netMinor,
    profileMinor: profile.netMinor,
    unassignedProductionMinor: unassigned.netMinor,
    sharedMinor: shared.netMinor,
    otherMinor: other.netMinor,
  });
  const lines: ExcludedLine[] = [];
  if (unlinked.postings > 0)
    lines.push({
      key: 'unlinked',
      title: `Unlinked orders (${unlinked.saleOrders})`,
      amountMinor: unlinked.netMinor,
      note: 'Paid orders with no supported source link, after their refunds and fees. They stay in the total.',
      evidence: unlinked.label,
    });
  if (profile.postings > 0)
    lines.push({
      key: 'profile',
      title: `Orders from a shared profile link (${profile.saleOrders})`,
      amountMinor: profile.netMinor,
      note: 'Credited to the account and campaign, not to one video.',
      evidence: profile.label,
    });
  if (unassigned.postings > 0)
    lines.push({
      key: 'unassigned_production',
      title: 'Production not tied to one video',
      amountMinor: unassigned.netMinor,
      note: 'Paid work recorded for a campaign or the workspace rather than one creative.',
      evidence: unassigned.label,
    });
  if (shared.postings > 0)
    lines.push({
      key: 'shared',
      title: 'Shared operating tools',
      amountMinor: shared.netMinor,
      note: 'A common cost, subtracted once for the month, not per approach.',
      evidence: shared.label,
    });
  if (other.postings > 0)
    lines.push({
      key: 'other',
      title: 'Other listed items',
      amountMinor: other.netMinor,
      note: 'Commission, disputes, ad spend or adjustments not tied to one order.',
      evidence: other.label,
    });

  return {
    currency: buckets.currency,
    contributionMinor: all.postings > 0 ? all.netMinor : null,
    contributionEvidence: all.postings > 0 ? all.label : 'unknown',
    paidOrders: salesObservable && sales ? sales.paidOrders : null,
    fullRefunds: salesObservable && sales ? sales.fullRefunds : null,
    linked: salesObservable && sales && sales.paidOrders > 0 ? linkedShare(sales.linkedOrders, sales.paidOrders) : null,
    salesEvidence: salesObservable ? 'observed' : 'unknown',
    approaches,
    excludes: {
      approachesMinor: rec.approachesMinor,
      lines,
      headlineMinor: rec.headlineMinor,
      reconciles: rec.headlineMinor === all.netMinor,
      unlinkedOrders: unlinked.saleOrders,
    },
  };
}

/** Conversion per tracked session, per approach and for both together (M5). Pure. */
export function conversionByApproach(funnel: FunnelTable): ConversionRow[] {
  const rows: ConversionRow[] = [];
  for (const angle of APPROACH_ORDER) {
    const of = funnel.rows.filter((r) => r.angle === angle);
    if (of.length === 0) continue;
    // Only rows with tracked sessions: their orders over their sessions (one eligible cohort).
    const cohort = trackedCohort(of);
    const sessions = cohort.sessions;
    const paid = cohort.paid;
    const conversion = rateOf(paid, sessions);
    rows.push({
      key: angle,
      label: APPROACH_LABELS[angle],
      sessions,
      paid,
      conversion,
      evidence: conversion === null ? 'unknown' : 'observed',
    });
  }
  if (rows.length > 0) {
    const conversion = funnel.total.conversion;
    rows.push({
      key: 'total',
      label: rows.length > 1 ? 'All tracked videos' : 'Tracked total',
      sessions: funnel.total.tracked.sessions,
      paid: funnel.total.tracked.paid,
      conversion,
      evidence: conversion === null ? 'unknown' : 'observed',
    });
  }
  return rows;
}

export async function buildDashboard(ctx: Ctx, month: Month): Promise<Dashboard> {
  const feed = await orderFeedHealth(ctx);
  const salesObservable = feed.status !== 'missing' || month.postings.some((p) => p.kind === 'sale' || p.kind === 'commission');
  const sales = await salesSummary(ctx, { period: month.period });
  const funnel = await buildFunnel(ctx, month, null);
  const home = ctx.workspace.settings.currency.toUpperCase();
  const buckets = [...month.buckets];
  // Currencies with paid orders but no postings yet still get their tiles.
  for (const figures of sales.byCurrency) {
    if (!buckets.some((b) => b.currency === figures.currency.toUpperCase())) {
      buckets.push({
        currency: figures.currency.toUpperCase(),
        byCreative: new Map(),
        profile: [],
        unlinked: [],
        unassignedProduction: [],
        shared: [],
        other: [],
        all: [],
      });
    }
  }
  if (buckets.length === 0) {
    buckets.push({
      currency: home,
      byCreative: new Map(),
      profile: [],
      unlinked: [],
      unassignedProduction: [],
      shared: [],
      other: [],
      all: [],
    });
  }
  const currencies = buckets.map((b) => {
    const figures = sales.byCurrency.find((f) => f.currency.toUpperCase() === b.currency) ?? null;
    return currencyDashboard(month, b, figures, salesObservable);
  });
  return {
    period: month.period,
    currencies,
    conversion: conversionByApproach(funnel),
    funnel,
    feed: {
      status: feed.status,
      reason: feed.reason,
      salesRecommendationsAllowed: feed.salesRecommendationsAllowed,
      source: feed.source,
    },
    testOrders: sales.testOrders,
    note: 'After listed costs: before taxes, labor and other unlisted costs.',
  };
}

/** The revenue dashboard of a month (default: the current month). */
export async function dashboard(ctx: Ctx, input: { period?: string | null } = {}): Promise<Dashboard> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, input.period);
  return buildDashboard(ctx, await loadMonth(ctx, period));
}

/** Weakest label of a set of bars (for a card heading). */
export function evidenceOfBars(bars: ApproachBar[]): EvidenceLabel {
  return weakestLabel(
    bars.map((b) => b.evidence),
    'unknown',
  );
}
