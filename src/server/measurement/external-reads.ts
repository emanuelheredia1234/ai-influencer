/**
 * Read-only lookups of other domains' tables.
 *
 * Measurement is pure aggregation over the other domains. Where an owning domain does not yet
 * export what a report needs (creative: campaigns, creatives, presenters, production cost per
 * creative; distribution: views per creative; commerce: individual ledger postings; evidence:
 * offers on hold), the read lives here, in one place, so the coupling is visible. Every query
 * is a SELECT inside the caller's workspace scope, filtered by workspace id. Nothing in this
 * file writes. When the owner exports an equivalent function, replace the read with a call.
 */
import { and, asc, desc, eq, lt, ne, or } from 'drizzle-orm';
import { campaigns, creatives, ledgerEntries, offerVersions, orders, platformMetrics, presenterVersions, presenters, publications } from '@/db/schema';
import type { CreativeAngle, EvidenceLabel, PrimaryOutcome } from '@/db/types';
import { countsAsRevenue } from '@/server/commerce';
import type { Ctx } from '@/server/core';

/**
 * commerce: the ledger postings of one reporting month (all currencies) that are money.
 * Postings of test-mode orders are left out exactly as commerce.monthlyLedger leaves them out
 * (commerce.countsAsRevenue), so every figure built from these postings reconciles to the
 * budget page's ledger and to commerce.salesSummary's paid orders.
 */
export interface PostingRow {
  id: string;
  kind: string;
  amountMinor: number;
  currency: string;
  label: EvidenceLabel;
  orderId: string | null;
  productId: string | null;
  campaignId: string | null;
  creativeId: string | null;
  presenterId: string | null;
  allocationRule: string | null;
  memo: string;
}

export async function readLedgerPostings(ctx: Ctx, period: string): Promise<PostingRow[]> {
  const rows = await ctx.db((tx) =>
    tx
      .select({
        id: ledgerEntries.id,
        kind: ledgerEntries.kind,
        amountMinor: ledgerEntries.amountMinor,
        currency: ledgerEntries.currency,
        label: ledgerEntries.label,
        orderId: ledgerEntries.orderId,
        productId: ledgerEntries.productId,
        campaignId: ledgerEntries.campaignId,
        creativeId: ledgerEntries.creativeId,
        presenterId: ledgerEntries.presenterId,
        allocationRule: ledgerEntries.allocationRule,
        memo: ledgerEntries.memo,
        orderIsTest: orders.isTest,
        orderIsDemo: orders.isDemo,
      })
      .from(ledgerEntries)
      .leftJoin(orders, and(eq(orders.id, ledgerEntries.orderId), eq(orders.workspaceId, ledgerEntries.workspaceId)))
      .where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.period, period)))
      .orderBy(asc(ledgerEntries.occurredAt), asc(ledgerEntries.id)),
  );
  return rows
    .filter((r) => r.orderIsTest === null || r.orderIsDemo === null || countsAsRevenue({ isTest: r.orderIsTest, isDemo: r.orderIsDemo }))
    .map(({ orderIsTest: _t, orderIsDemo: _d, ...row }) => row);
}

/** creative: campaigns of the workspace. */
export interface CampaignRow {
  id: string;
  code: string;
  name: string;
  productId: string;
  primaryOutcome: PrimaryOutcome;
  status: string;
  currency: string;
  presenterVersionId: string | null;
}

export async function readCampaigns(ctx: Ctx): Promise<CampaignRow[]> {
  return ctx.db((tx) =>
    tx
      .select({
        id: campaigns.id,
        code: campaigns.code,
        name: campaigns.name,
        productId: campaigns.productId,
        primaryOutcome: campaigns.primaryOutcome,
        status: campaigns.status,
        currency: campaigns.currency,
        presenterVersionId: campaigns.presenterVersionId,
      })
      .from(campaigns)
      .where(eq(campaigns.workspaceId, ctx.workspaceId))
      .orderBy(asc(campaigns.createdAt), asc(campaigns.id)),
  );
}

/** creative: creatives of the workspace (optionally one campaign). */
export interface CreativeRow {
  id: string;
  code: string;
  title: string;
  angle: CreativeAngle;
  status: string;
  campaignId: string;
  presenterVersionId: string | null;
}

export async function readCreatives(ctx: Ctx, filters: { campaignId?: string | null } = {}): Promise<CreativeRow[]> {
  return ctx.db((tx) =>
    tx
      .select({
        id: creatives.id,
        code: creatives.code,
        title: creatives.title,
        angle: creatives.angle,
        status: creatives.status,
        campaignId: creatives.campaignId,
        presenterVersionId: creatives.presenterVersionId,
      })
      .from(creatives)
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), ...(filters.campaignId ? [eq(creatives.campaignId, filters.campaignId)] : [])))
      .orderBy(asc(creatives.code), asc(creatives.id)),
  );
}

/** creative: presenter versions with their presenter's name and code. */
export interface PresenterVersionRow {
  id: string;
  presenterId: string;
  name: string;
  code: string;
  revisionNo: number;
}

export async function readPresenterVersions(ctx: Ctx): Promise<PresenterVersionRow[]> {
  return ctx.db((tx) =>
    tx
      .select({
        id: presenterVersions.id,
        presenterId: presenterVersions.presenterId,
        name: presenters.name,
        code: presenters.code,
        revisionNo: presenterVersions.revisionNo,
      })
      .from(presenterVersions)
      .innerJoin(presenters, and(eq(presenters.id, presenterVersions.presenterId), eq(presenters.workspaceId, presenterVersions.workspaceId)))
      .where(eq(presenterVersions.workspaceId, ctx.workspaceId)),
  );
}

/**
 * distribution: platform-reported views per creative, as of the end of a period. For each
 * publication the latest capture before `until` is taken (views are lifetime aggregates the
 * platform supplies, never per viewer), then summed per creative. Creatives without any
 * capture are absent: their views are unknown, not zero.
 */
export async function readViewsByCreative(ctx: Ctx, until: Date): Promise<Map<string, { views: number; label: EvidenceLabel }>> {
  const rows = await ctx.db((tx) =>
    tx
      .select({
        publicationId: platformMetrics.publicationId,
        creativeId: publications.creativeId,
        views: platformMetrics.views,
        label: platformMetrics.label,
        capturedAt: platformMetrics.capturedAt,
      })
      .from(platformMetrics)
      .innerJoin(publications, and(eq(publications.id, platformMetrics.publicationId), eq(publications.workspaceId, platformMetrics.workspaceId)))
      .where(and(eq(platformMetrics.workspaceId, ctx.workspaceId), lt(platformMetrics.capturedAt, until)))
      .orderBy(desc(platformMetrics.capturedAt), desc(platformMetrics.id)),
  );
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.views === null) continue;
    if (!latest.has(row.publicationId)) latest.set(row.publicationId, row);
  }
  const out = new Map<string, { views: number; label: EvidenceLabel }>();
  for (const row of latest.values()) {
    const prev = out.get(row.creativeId);
    const label: EvidenceLabel = prev && prev.label !== row.label ? weaker(prev.label, row.label) : row.label;
    out.set(row.creativeId, {
      views: (prev?.views ?? 0) + (row.views ?? 0),
      label,
    });
  }
  return out;
}

function weaker(a: EvidenceLabel, b: EvidenceLabel): EvidenceLabel {
  const rank: Record<EvidenceLabel, number> = {
    observed: 0,
    self_reported: 1,
    modeled: 2,
    unknown: 3,
  };
  return rank[b] > rank[a] ? b : a;
}

/**
 * evidence: products whose live offer is held (status on_hold, or price copy suppressed
 * while a price conflict is open). Counted once per product.
 */
export async function readOffersOnHold(ctx: Ctx): Promise<{ productId: string; offerVersionId: string }[]> {
  const rows = await ctx.db((tx) =>
    tx
      .select({
        productId: offerVersions.productId,
        offerVersionId: offerVersions.id,
      })
      .from(offerVersions)
      .where(
        and(
          eq(offerVersions.workspaceId, ctx.workspaceId),
          ne(offerVersions.status, 'superseded'),
          or(eq(offerVersions.status, 'on_hold'), eq(offerVersions.priceCopySuppressed, true)),
        ),
      )
      .orderBy(asc(offerVersions.productId), desc(offerVersions.versionNo)),
  );
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.productId) ? false : (seen.add(r.productId), true)));
}
