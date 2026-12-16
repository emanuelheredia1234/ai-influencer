/**
 * Counting helpers for measurement (REQUIREMENTS A2, A6, A7, M2, X1). Every count is filtered
 * by workspace and period; bot, preview, prefetch and test traffic never enters a total. A
 * number that the available access cannot observe is null with the label `unknown`, never 0.
 */
import { and, count, countDistinct, eq, gte, inArray, lt, max, ne, sql, type SQL } from 'drizzle-orm';
import { clicks, events, landingPages, links, sessionClicks, visitorSessions } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { MINUTE } from '@/lib/time';
import { requireRole, type Ctx } from '@/server/core';
import { periodBounds } from './period';

export interface FunnelFilters {
  /** `YYYY-MM` in the workspace time zone. Absent = all time. */
  period?: string | null;
  campaignId?: string | null;
  creativeId?: string | null;
  linkId?: string | null;
  /** One landing page: its links' clicks, its sessions and its events. */
  landingPageId?: string | null;
}

export interface FunnelCounts {
  /** Human redirect clicks on the matching links. */
  clicks: number;
  /** Measured sessions on first-party pages (null when only external links match). */
  sessions: number | null;
  /** Distinct visitors behind those sessions. */
  visitors: number | null;
  /** Sessions that reached each scroll depth. */
  scroll: { p25: number | null; p50: number | null; p75: number | null; p100: number | null };
  /** Sample image clicks (events). */
  sampleClicks: number | null;
  /** Call-to-action clicks (events). */
  ctaClicks: number | null;
  /** Sessions that started checkout. */
  checkoutStarts: number | null;
  /** Requests filtered out of `clicks`, by reason (A7). */
  excluded: { bot: number; preview: number; prefetch: number; test: number };
  labels: {
    clicks: EvidenceLabel;
    sessions: EvidenceLabel;
    scroll: EvidenceLabel;
    sampleClicks: EvidenceLabel;
    ctaClicks: EvidenceLabel;
    checkoutStarts: EvidenceLabel;
  };
  period: string | null;
}

function linkConditions(ctx: Ctx, filters: FunnelFilters): SQL[] {
  const conditions: SQL[] = [eq(links.workspaceId, ctx.workspaceId)];
  if (filters.campaignId) conditions.push(eq(links.campaignId, filters.campaignId));
  if (filters.creativeId) conditions.push(eq(links.creativeId, filters.creativeId));
  if (filters.linkId) conditions.push(eq(links.id, filters.linkId));
  if (filters.landingPageId) conditions.push(eq(links.landingPageId, filters.landingPageId));
  return conditions;
}

/**
 * Funnel counts for a period and an optional campaign, creative or link. Clicks are always
 * observable through the redirect; page metrics only where a first-party page is the
 * destination (A2 "landing page access").
 */
export async function funnelCounts(ctx: Ctx, filters: FunnelFilters = {}): Promise<FunnelCounts> {
  requireRole(ctx, 'viewer');
  const bounds = filters.period ? periodBounds(filters.period, ctx.workspace.settings.timezone) : null;
  const filteredByLink = Boolean(filters.campaignId || filters.creativeId || filters.linkId);

  return ctx.db(async (tx) => {
    const matchingLinks = await tx
      .select({ id: links.id, destinationKind: links.destinationKind })
      .from(links)
      .where(and(...linkConditions(ctx, filters)));
    const linkIds = matchingLinks.map((l) => l.id);
    const anyLinks = linkIds.length > 0;

    const clickTime: SQL[] = bounds ? [gte(clicks.occurredAt, bounds.start), lt(clicks.occurredAt, bounds.end)] : [];
    const clickRows = anyLinks
      ? await tx
          .select({ classification: clicks.classification, n: count() })
          .from(clicks)
          .where(and(eq(clicks.workspaceId, ctx.workspaceId), inArray(clicks.linkId, linkIds), ...clickTime))
          .groupBy(clicks.classification)
      : [];
    const byClass = (c: string) => Number(clickRows.find((r) => r.classification === c)?.n ?? 0);

    // Page metrics need a first-party page in the path.
    let pageObservable: boolean;
    if (filters.landingPageId) pageObservable = true;
    else if (filteredByLink) pageObservable = matchingLinks.some((l) => l.destinationKind === 'landing_page');
    else {
      const [page] = await tx.select({ id: landingPages.id }).from(landingPages).where(eq(landingPages.workspaceId, ctx.workspaceId)).limit(1);
      pageObservable = Boolean(page);
    }

    const blank = {
      clicks: byClass('human'),
      sessions: null,
      visitors: null,
      scroll: { p25: null, p50: null, p75: null, p100: null },
      sampleClicks: null,
      ctaClicks: null,
      checkoutStarts: null,
      excluded: { bot: byClass('bot'), preview: byClass('preview'), prefetch: byClass('prefetch'), test: byClass('test') },
      labels: {
        clicks: 'observed' as const,
        sessions: 'unknown' as const,
        scroll: 'unknown' as const,
        sampleClicks: 'unknown' as const,
        ctaClicks: 'unknown' as const,
        checkoutStarts: 'unknown' as const,
      },
      period: filters.period ?? null,
    };
    if (!pageObservable) return blank;

    // Sessions: measured (not declined), not test traffic, started in the period; when a
    // link filter is set, only sessions that arrived through one of those links.
    const sessionTime: SQL[] = bounds ? [gte(visitorSessions.startedAt, bounds.start), lt(visitorSessions.startedAt, bounds.end)] : [];
    // Only sessions measurement is permitted for: consent granted, or unanswered in an opt_out
    // workspace (same rule as attributionPermitted). An opt_in visitor who has not answered is
    // a necessary-only session and is not counted.
    const measured: SQL =
      ctx.workspace.settings.consentMode === 'opt_in' ? eq(visitorSessions.consent, 'granted') : ne(visitorSessions.consent, 'declined');
    const sessionBase: SQL[] = [eq(visitorSessions.workspaceId, ctx.workspaceId), measured, eq(visitorSessions.isTest, false), ...sessionTime];
    if (filters.landingPageId) sessionBase.push(eq(visitorSessions.landingPageId, filters.landingPageId));
    if (filteredByLink) {
      sessionBase.push(
        sql`exists (select 1 from ${sessionClicks} sc where sc.session_id = ${visitorSessions.id} and sc.workspace_id = ${ctx.workspaceId} and sc.link_id in ${linkIds.length > 0 ? linkIds : ['']})`,
      );
    }
    const [sessionRow] = await tx
      .select({ sessions: count(), visitors: countDistinct(visitorSessions.visitorKey) })
      .from(visitorSessions)
      .where(and(...sessionBase));

    const eventTime: SQL[] = bounds ? [gte(events.occurredAt, bounds.start), lt(events.occurredAt, bounds.end)] : [];
    const eventBase: SQL[] = [eq(events.workspaceId, ctx.workspaceId), ...eventTime];
    if (filters.landingPageId) eventBase.push(eq(events.landingPageId, filters.landingPageId));
    if (filteredByLink) eventBase.push(inArray(events.linkId, linkIds.length > 0 ? linkIds : ['']));
    const eventRows = await tx
      .select({ type: events.type, n: count(), sessions: countDistinct(events.sessionId) })
      .from(events)
      .innerJoin(visitorSessions, and(eq(visitorSessions.id, events.sessionId), eq(visitorSessions.workspaceId, events.workspaceId)))
      .where(and(...eventBase, eq(visitorSessions.isTest, false)))
      .groupBy(events.type);
    const ev = (type: string) => eventRows.find((r) => r.type === type);
    const distinct = (type: string) => Number(ev(type)?.sessions ?? 0);
    const total = (type: string) => Number(ev(type)?.n ?? 0);

    return {
      ...blank,
      sessions: Number(sessionRow?.sessions ?? 0),
      visitors: Number(sessionRow?.visitors ?? 0),
      scroll: { p25: distinct('scroll_25'), p50: distinct('scroll_50'), p75: distinct('scroll_75'), p100: distinct('scroll_100') },
      sampleClicks: total('sample_click'),
      ctaClicks: total('cta_click'),
      checkoutStarts: distinct('checkout_start'),
      labels: {
        clicks: 'observed',
        sessions: 'observed',
        scroll: 'observed',
        sampleClicks: 'observed',
        ctaClicks: 'observed',
        checkoutStarts: 'observed',
      },
    };
  });
}

export interface LinkClickCount {
  linkId: string;
  placement: string;
  clicks: number;
  excluded: number;
}

/** Human clicks per link and placement in a period (A1: distinct clickable placements). */
export async function clicksByLink(ctx: Ctx, filters: FunnelFilters = {}): Promise<LinkClickCount[]> {
  requireRole(ctx, 'viewer');
  const bounds = filters.period ? periodBounds(filters.period, ctx.workspace.settings.timezone) : null;
  return ctx.db(async (tx) => {
    const time: SQL[] = bounds ? [gte(clicks.occurredAt, bounds.start), lt(clicks.occurredAt, bounds.end)] : [];
    const rows = await tx
      .select({
        linkId: links.id,
        placement: links.placement,
        clicks: sql<number>`count(${clicks.id}) filter (where ${clicks.classification} = 'human')`.mapWith(Number),
        excluded: sql<number>`count(${clicks.id}) filter (where ${clicks.classification} <> 'human')`.mapWith(Number),
      })
      .from(links)
      .leftJoin(clicks, and(eq(clicks.linkId, links.id), eq(clicks.workspaceId, links.workspaceId), ...time))
      .where(and(...linkConditions(ctx, filters)))
      .groupBy(links.id, links.placement)
      .orderBy(links.placement);
    return rows;
  });
}

export interface TrackingHealth {
  lastEventAt: Date | null;
  /** Last human click on a link that leads to a first-party page. */
  lastClickAt: Date | null;
  /** Clicks keep arriving but the pages have sent no events for `quietMinutes` (X4 tracking loss). */
  quiet: boolean;
  quietMinutes: number;
}

/**
 * Whether page tracking still works. Only links to first-party pages can produce events, so
 * external-link clicks never make the workspace look quiet.
 */
export async function trackingHealth(ctx: Ctx, opts: { quietMinutes?: number; landingPageId?: string } = {}): Promise<TrackingHealth> {
  requireRole(ctx, 'viewer');
  const quietMinutes = opts.quietMinutes && opts.quietMinutes > 0 ? opts.quietMinutes : 120;
  return ctx.db(async (tx) => {
    const eventWhere = [eq(events.workspaceId, ctx.workspaceId)];
    if (opts.landingPageId) eventWhere.push(eq(events.landingPageId, opts.landingPageId));
    const [eventRow] = await tx.select({ last: max(events.occurredAt) }).from(events).where(and(...eventWhere));

    const linkWhere = [eq(links.workspaceId, ctx.workspaceId), eq(links.destinationKind, 'landing_page' as const)];
    if (opts.landingPageId) linkWhere.push(eq(links.landingPageId, opts.landingPageId));
    const [clickRow] = await tx
      .select({ last: max(clicks.occurredAt) })
      .from(clicks)
      .innerJoin(links, and(eq(links.id, clicks.linkId), eq(links.workspaceId, clicks.workspaceId)))
      .where(and(...linkWhere, eq(clicks.classification, 'human')));

    const lastEventAt = eventRow?.last ? new Date(eventRow.last) : null;
    const lastClickAt = clickRow?.last ? new Date(clickRow.last) : null;
    const now = ctx.now().getTime();
    const windowStart = new Date(now - quietMinutes * MINUTE);
    // Clicks in the window that had time to turn into a page view (five minutes).
    const [recent] = await tx
      .select({ n: count() })
      .from(clicks)
      .innerJoin(links, and(eq(links.id, clicks.linkId), eq(links.workspaceId, clicks.workspaceId)))
      .where(and(...linkWhere, eq(clicks.classification, 'human'), gte(clicks.occurredAt, windowStart), lt(clicks.occurredAt, new Date(now - 5 * MINUTE))));
    const clicksArrived = Number(recent?.n ?? 0) > 0;
    const noRecentEvents = lastEventAt === null || lastEventAt.getTime() < windowStart.getTime();
    const quiet = clicksArrived && noRecentEvents;
    return { lastEventAt, lastClickAt, quiet, quietMinutes };
  });
}
