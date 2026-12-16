/**
 * Per-creative funnel (REQUIREMENTS M2, A2, A6, A7): Views, Clicks, Sessions, Starts, Paid,
 * Refunds, plus a "Tracked total" row.
 *
 * - Views are aggregate counts supplied by the platforms (distribution's metrics import).
 * - Clicks are human redirect clicks on the creative's own links: one link per distinct
 *   clickable placement, so shared profile links never inflate a video's clicks.
 * - Sessions and starts exist only where a first-party page is the destination; with an
 *   external link only they stay unknown (blank), never 0.
 * - Paid and refunds come from the order ledger by marketing credit (commerce.creativeOrderCounts,
 *   the same orders commerce.salesSummary counts per creative).
 */
import type { EvidenceLabel } from '@/db/types';
import { requireRole, type Ctx } from '@/server/core';
import { creativeOrderCounts } from '@/server/commerce';
import { viewsByCreative } from '@/server/distribution';
import { funnelCounts } from '@/server/traffic';
import { isPartial, rateOf, sumKnown, weakestLabel } from './calc';
import { loadMonth, resolvePeriod, type CreativeRow, type Month } from './month';

export interface FunnelRow {
  creativeId: string;
  code: string;
  title: string;
  angle: CreativeRow['angle'];
  campaignId: string;
  campaignCode: string | null;
  presenterVersionId: string | null;
  views: number | null;
  clicks: number | null;
  sessions: number | null;
  /** Distinct measured visitors behind the sessions (for X3). */
  visitors: number | null;
  starts: number | null;
  paid: number | null;
  /** Fully refunded orders among `paid`. */
  refunds: number | null;
  /** Paid conversion per tracked session. */
  conversion: number | null;
  /** Requests kept out of `clicks` (bots, previews, prefetches, tests). */
  excludedClicks: number;
  labels: {
    views: EvidenceLabel;
    clicks: EvidenceLabel;
    sessions: EvidenceLabel;
    starts: EvidenceLabel;
    paid: EvidenceLabel;
    refunds: EvidenceLabel;
  };
}

export interface FunnelTotal {
  views: number | null;
  clicks: number | null;
  sessions: number | null;
  visitors: number | null;
  starts: number | null;
  paid: number | null;
  refunds: number | null;
  /**
   * Paid conversion per tracked session: paid orders of the rows that have tracked sessions,
   * over those sessions. Orders of rows without tracked sessions (an external seller link
   * only) never enter it; they are counted in `untrackedPaid` instead.
   */
  conversion: number | null;
  /** The eligible cohort (rows with tracked sessions): the same rows for every rate and X3 reading. */
  tracked: TrackedCohort;
  /** Paid orders of rows without tracked sessions; shown apart, never divided by other rows' sessions. */
  untrackedPaid: number | null;
  excludedClicks: number;
  /** Columns where some rows are blank: the total covers only the known rows. */
  partial: {
    views: boolean;
    sessions: boolean;
    starts: boolean;
    paid: boolean;
  };
  labels: FunnelRow['labels'];
}

export interface FunnelTable {
  period: string;
  campaignId: string | null;
  rows: FunnelRow[];
  total: FunnelTotal;
  /** A7: shown when clicks exceed sessions. */
  clicksVsSessionsNote: string | null;
  notes: string[];
}

export const A7_NOTE =
  'More clicks than sessions is normal: repeat taps, link previews, tabs closed before the page loaded, and visitors who declined measurement all count as clicks without a session. Inspect redirects and page-load failures before concluding that buyers abandoned.';

/** The rows with tracked sessions and their sums: one eligible cohort for conversion and X3. */
export interface TrackedCohort {
  creativeIds: string[];
  clicks: number | null;
  sessions: number | null;
  visitors: number | null;
  starts: number | null;
  paid: number | null;
}

/** Pure: restrict a set of rows to those with tracked sessions and add them up. */
export function trackedCohort(rows: FunnelRow[]): TrackedCohort {
  const of = rows.filter((r) => r.sessions !== null);
  return {
    creativeIds: of.map((r) => r.creativeId),
    clicks: sumKnown(of.map((r) => r.clicks)),
    sessions: sumKnown(of.map((r) => r.sessions)),
    visitors: sumKnown(of.map((r) => r.visitors)),
    starts: sumKnown(of.map((r) => r.starts)),
    paid: sumKnown(of.map((r) => r.paid)),
  };
}

/** Row arithmetic, pure: the "Tracked total" of a set of rows. */
export function totalOf(rows: FunnelRow[]): FunnelTotal {
  const col = <K extends 'views' | 'clicks' | 'sessions' | 'visitors' | 'starts' | 'paid' | 'refunds'>(key: K) => rows.map((r) => r[key]);
  const sessions = sumKnown(col('sessions'));
  const paid = sumKnown(col('paid'));
  const tracked = trackedCohort(rows);
  const untrackedPaid = sumKnown(rows.filter((r) => r.sessions === null).map((r) => r.paid));
  const label = (key: keyof FunnelRow['labels']) =>
    rows.length === 0
      ? 'unknown'
      : weakestLabel(
          rows.filter((r) => r.labels[key] !== 'unknown').map((r) => r.labels[key]),
          'unknown',
        );
  return {
    views: sumKnown(col('views')),
    clicks: sumKnown(col('clicks')),
    sessions,
    visitors: sumKnown(col('visitors')),
    starts: sumKnown(col('starts')),
    paid,
    refunds: sumKnown(col('refunds')),
    conversion: rateOf(tracked.paid, tracked.sessions),
    tracked,
    untrackedPaid,
    excludedClicks: rows.reduce((t, r) => t + r.excludedClicks, 0),
    partial: {
      views: isPartial(col('views')),
      sessions: isPartial(col('sessions')),
      starts: isPartial(col('starts')),
      paid: isPartial(col('paid')),
    },
    labels: {
      views: label('views'),
      clicks: label('clicks'),
      sessions: label('sessions'),
      starts: label('starts'),
      paid: label('paid'),
      refunds: label('refunds'),
    },
  };
}

/** Funnel rows of one month, from an already loaded month. */
export async function buildFunnel(ctx: Ctx, month: Month, campaignId: string | null): Promise<FunnelTable> {
  const views = new Map((await viewsByCreative(ctx, { period: month.period })).map((v) => [v.creativeId, v]));
  const withPostings = new Set(month.buckets.flatMap((b) => [...b.byCreative.keys()]));
  const orderCounts = new Map((await creativeOrderCounts(ctx, month.period)).map((c) => [c.creativeId, c]));
  const rows: FunnelRow[] = [];
  for (const creative of month.creatives) {
    if (campaignId && creative.campaignId !== campaignId) continue;
    const counts = await funnelCounts(ctx, {
      period: month.period,
      creativeId: creative.id,
    });
    const paidAll = orderCounts.get(creative.id)?.paidOrders ?? 0;
    const fullRefunds = orderCounts.get(creative.id)?.fullRefunds ?? 0;
    const viewRow = views.get(creative.id) ?? null;
    const excluded = counts.excluded.bot + counts.excluded.preview + counts.excluded.prefetch + counts.excluded.test;
    // A video appears in the month it has something to show: views, clicks, orders or costs.
    const active = counts.clicks > 0 || excluded > 0 || viewRow !== null || paidAll > 0 || withPostings.has(creative.id);
    if (!active) continue;
    // With only an external link and no order credited, purchases cannot be observed (A2).
    const salesObservable = counts.sessions !== null || paidAll > 0;
    const campaign = month.campaignById.get(creative.campaignId) ?? null;
    rows.push({
      creativeId: creative.id,
      code: creative.code,
      title: creative.title,
      angle: creative.angle,
      campaignId: creative.campaignId,
      campaignCode: campaign?.code ?? null,
      presenterVersionId: creative.presenterVersionId ?? campaign?.presenterVersionId ?? null,
      views: viewRow?.views ?? null,
      clicks: counts.clicks,
      sessions: counts.sessions,
      visitors: counts.visitors,
      starts: counts.checkoutStarts,
      paid: salesObservable ? paidAll : null,
      refunds: salesObservable ? fullRefunds : null,
      conversion: salesObservable ? rateOf(paidAll, counts.sessions) : null,
      excludedClicks: excluded,
      labels: {
        views: viewRow?.label ?? 'unknown',
        clicks: counts.labels.clicks,
        sessions: counts.labels.sessions,
        starts: counts.labels.checkoutStarts,
        paid: salesObservable ? 'observed' : 'unknown',
        refunds: salesObservable ? 'observed' : 'unknown',
      },
    });
  }
  const total = totalOf(rows);
  const notes = [
    'Views are aggregate counts supplied by the platforms; the studio cannot check them.',
    'Clicks are human redirect clicks on each video’s own links, one link per clickable placement. Bots, link previews and tests are left out.',
    'Refunds count fully refunded orders; partial refunds reduce contribution only.',
  ];
  if (total.partial.sessions || total.partial.views) notes.push('Some rows have no figure for a column (blank); the total covers the rows that do.');
  if (total.untrackedPaid !== null && total.untrackedPaid > 0) {
    notes.push(
      `${total.untrackedPaid} paid ${total.untrackedPaid === 1 ? 'order comes' : 'orders come'} from videos without tracked sessions (an external seller link). They count in Paid but not in conversion per tracked session.`,
    );
  }
  if (rows.some((r) => r.sessions !== null) && rows.length > 1) {
    notes.push('A visitor who arrived through two videos is counted under each.');
  }
  return {
    period: month.period,
    campaignId,
    rows,
    total,
    clicksVsSessionsNote: total.clicks !== null && total.sessions !== null && total.clicks > total.sessions ? A7_NOTE : null,
    notes,
  };
}

/** M2 per-creative funnel for a month, optionally one campaign. */
export async function funnelTable(ctx: Ctx, input: { period?: string | null; campaignId?: string | null } = {}): Promise<FunnelTable> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, input.period);
  const month = await loadMonth(ctx, period);
  // A campaign of another workspace (or none) simply matches no creative here.
  return buildFunnel(ctx, month, input.campaignId || null);
}
