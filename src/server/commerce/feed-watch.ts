/**
 * Order feed health (REQUIREMENTS Q4, release 04 exit test, A2).
 *
 * The studio may only recommend on sales it can observe. When the order feed is missing, failing
 * or goes quiet unexpectedly, sales-based recommendations are suspended and the owner is told.
 *
 * - Owned checkout: the feed is the stream of verified payment events.
 * - Seller feed: the imports of seller or affiliate reports.
 * - "Quiet" = the recent baseline predicts at least three events in the quiet window, and none
 *   arrived. A shop that never sold is "missing", not "quiet".
 */
import { and, count, desc, eq, gte, inArray, lt, max, min } from 'drizzle-orm';
import { orders, paymentEvents, sellerFeedRecords } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { DAY, HOUR } from '@/lib/time';
import { enqueueJob, logActivity, requireRole, resolveAttention, upsertAttention, type Ctx } from '@/server/core';

export const QUIET_WINDOW_MS = 72 * HOUR;
const BASELINE_MS = 28 * DAY;
/** A rate is never measured over less than a week, so a first burst does not set the bar. */
const MIN_SPAN_MS = 7 * DAY;
/** Events the baseline must predict in the quiet window before silence counts as unexpected. */
const EXPECTED_MINIMUM = 3;

export type FeedStatus = 'ok' | 'quiet' | 'missing' | 'failing';

export interface FeedHealth {
  status: FeedStatus;
  /** False whenever the feed is missing, failing or quiet: no sales-based recommendation. */
  salesRecommendationsAllowed: boolean;
  /** Plain explanation for the owner. */
  reason: string;
  source: 'owned_checkout' | 'seller_feed' | 'none';
  lastEventAt: Date | null;
  lastPaidAt: Date | null;
  lastFeedImportAt: Date | null;
  /** Events the baseline predicted for the quiet window (null without a baseline). */
  expectedInWindow: number | null;
  eventsInWindow: number;
  failedEventsInWindow: number;
  label: EvidenceLabel;
  checkedAt: Date;
}

/** Health of the order feed of this workspace. */
export async function orderFeedHealth(ctx: Ctx): Promise<FeedHealth> {
  requireRole(ctx, 'viewer');
  const now = ctx.now();
  const windowStart = new Date(now.getTime() - QUIET_WINDOW_MS);
  const baselineStart = new Date(windowStart.getTime() - BASELINE_MS);
  return ctx.db(async (tx) => {
    const ws = eq(paymentEvents.workspaceId, ctx.workspaceId);
    const [last] = await tx.select({ at: max(paymentEvents.receivedAt) }).from(paymentEvents).where(ws);
    const [inWindow] = await tx
      .select({ n: count() })
      .from(paymentEvents)
      .where(and(ws, gte(paymentEvents.receivedAt, windowStart)));
    const [failed] = await tx
      .select({ n: count() })
      .from(paymentEvents)
      .where(and(ws, gte(paymentEvents.receivedAt, windowStart), eq(paymentEvents.status, 'failed')));
    const [baseline] = await tx
      .select({ n: count(), first: min(paymentEvents.receivedAt) })
      .from(paymentEvents)
      .where(and(ws, gte(paymentEvents.receivedAt, baselineStart), lt(paymentEvents.receivedAt, windowStart)));
    const [lastPaid] = await tx
      .select({ at: orders.paidAt })
      .from(orders)
      .where(and(eq(orders.workspaceId, ctx.workspaceId), inArray(orders.status, ['paid'])))
      .orderBy(desc(orders.paidAt))
      .limit(1);
    const [feed] = await tx
      .select({ at: max(sellerFeedRecords.importedAt), n: count() })
      .from(sellerFeedRecords)
      .where(eq(sellerFeedRecords.workspaceId, ctx.workspaceId));
    const [feedBaseline] = await tx
      .select({ n: count(), first: min(sellerFeedRecords.importedAt) })
      .from(sellerFeedRecords)
      .where(and(eq(sellerFeedRecords.workspaceId, ctx.workspaceId), gte(sellerFeedRecords.importedAt, baselineStart), lt(sellerFeedRecords.importedAt, windowStart)));
    const [feedWindow] = await tx
      .select({ n: count() })
      .from(sellerFeedRecords)
      .where(and(eq(sellerFeedRecords.workspaceId, ctx.workspaceId), gte(sellerFeedRecords.importedAt, windowStart)));

    const lastEventAt = last?.at ? new Date(last.at) : null;
    const lastFeedImportAt = feed?.at ? new Date(feed.at) : null;
    const eventsInWindow = Number(inWindow?.n ?? 0);
    const failedEventsInWindow = Number(failed?.n ?? 0);
    const baselineEvents = Number(baseline?.n ?? 0);
    const feedRecords = Number(feed?.n ?? 0);
    const owned = lastEventAt !== null;
    const source: FeedHealth['source'] = owned ? 'owned_checkout' : feedRecords > 0 ? 'seller_feed' : 'none';
    // Rate over the part of the baseline the shop was actually active (at least a week).
    const expectedFrom = (n: number, first: Date | string | null | undefined) => {
      if (n === 0 || !first) return 0;
      const span = Math.max(MIN_SPAN_MS, windowStart.getTime() - Math.max(baselineStart.getTime(), new Date(first).getTime()));
      return (n * QUIET_WINDOW_MS) / span;
    };
    const expected =
      source === 'owned_checkout'
        ? expectedFrom(baselineEvents, baseline?.first)
        : source === 'seller_feed'
          ? expectedFrom(Number(feedBaseline?.n ?? 0), feedBaseline?.first)
          : null;
    const recent = source === 'owned_checkout' ? eventsInWindow : Number(feedWindow?.n ?? 0);

    const base = {
      source,
      lastEventAt,
      lastPaidAt: lastPaid?.at ?? null,
      lastFeedImportAt,
      expectedInWindow: expected === null ? null : Math.round(expected * 10) / 10,
      eventsInWindow,
      failedEventsInWindow,
      label: 'observed' as const,
      checkedAt: now,
    };
    if (source === 'none') {
      return {
        ...base,
        status: 'missing' as const,
        salesRecommendationsAllowed: false,
        reason: 'No verified order feed yet: no payment event and no seller report has arrived. Sales-based recommendations stay off until one does.',
      };
    }
    if (failedEventsInWindow > 0 && failedEventsInWindow >= eventsInWindow) {
      return {
        ...base,
        status: 'failing' as const,
        salesRecommendationsAllowed: false,
        reason: `Every payment event in the last ${QUIET_WINDOW_MS / HOUR} hours failed to process. Sales figures may be incomplete, so sales-based recommendations are suspended.`,
      };
    }
    if (expected !== null && expected >= EXPECTED_MINIMUM && recent === 0) {
      return {
        ...base,
        status: 'quiet' as const,
        salesRecommendationsAllowed: false,
        reason: `The order feed went quiet: about ${Math.round(expected)} events were expected in the last ${QUIET_WINDOW_MS / HOUR} hours and none arrived. Sales-based recommendations are suspended until it is checked.`,
      };
    }
    return {
      ...base,
      status: 'ok' as const,
      salesRecommendationsAllowed: true,
      reason: source === 'owned_checkout' ? 'Verified payment events are arriving.' : 'Seller reports are arriving.',
    };
  });
}

/** Queue the next feed check three days out (one per day; inside the caller's transaction). */
export async function scheduleFeedWatch(ctx: Ctx, from: Date = ctx.now()): Promise<void> {
  const runAt = new Date(from.getTime() + QUIET_WINDOW_MS + HOUR);
  await enqueueJob(ctx, {
    type: 'feed.watch',
    taskKey: `feed.watch:${runAt.toISOString().slice(0, 10)}`,
    payload: {},
    runAt,
  });
}

/** The `feed.watch` job: flag a quiet or failing feed, clear the flag when it recovers. */
export async function watchOrderFeed(ctx: Ctx): Promise<FeedHealth> {
  const health = await orderFeedHealth(ctx);
  const key = 'order_feed_quiet';
  if (health.status === 'quiet' || health.status === 'failing') {
    await ctx.db(async () => {
      await upsertAttention(ctx, {
        kind: 'held',
        code: health.status === 'quiet' ? 'order_feed_quiet' : 'order_feed_failing',
        title: health.status === 'quiet' ? 'The order feed went quiet' : 'Payment events are failing',
        body: health.reason,
        actionLabel: 'Check orders',
        actionHref: '/app/orders',
        dedupeKey: key,
      });
      await logActivity(ctx, {
        workflow: 'system',
        action: `feed.${health.status}`,
        summary: health.reason,
        subjectType: 'order_feed',
        subjectId: ctx.workspaceId,
        detail: { expectedInWindow: health.expectedInWindow, eventsInWindow: health.eventsInWindow },
      });
    });
  } else {
    await resolveAttention(ctx, key);
  }
  // Keep watching while the shop has recent activity.
  const lastActivity = Math.max(health.lastEventAt?.getTime() ?? 0, health.lastFeedImportAt?.getTime() ?? 0);
  if (lastActivity > 0 && ctx.now().getTime() - lastActivity < 60 * DAY) {
    await enqueueJob(ctx, {
      type: 'feed.watch',
      taskKey: `feed.watch:${new Date(ctx.now().getTime() + DAY).toISOString().slice(0, 10)}`,
      payload: {},
      runAt: new Date(ctx.now().getTime() + DAY),
    });
  }
  return health;
}
