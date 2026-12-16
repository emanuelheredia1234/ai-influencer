/**
 * Read-only lookups of other domains' tables.
 *
 * They stay here on purpose: creative, distribution and commerce import traffic (links,
 * attribution, sessions), so traffic importing them back would make an import cycle; the reads
 * run on the caller's transaction (`tx`), including the public page and checkout scopes where
 * the owners' exports (which require a workspace member) refuse; and several are batch lookups
 * of a few columns no export offers. Every query here is a SELECT inside the caller's
 * workspace transaction, filtered by workspace id. Nothing in this file writes.
 */
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { assets, campaigns, claims, creatives, offerVersions, orders, presenterVersions, products, publications } from '@/db/schema';

/** evidence: the offer facts a landing page shows (price, currency, price-copy suppression). */
export async function readOfferVersion(tx: Tx, workspaceId: string, offerVersionId: string) {
  const [row] = await tx
    .select({
      id: offerVersions.id,
      productId: offerVersions.productId,
      versionNo: offerVersions.versionNo,
      status: offerVersions.status,
      title: offerVersions.title,
      summary: offerVersions.summary,
      contents: offerVersions.contents,
      priceMinor: offerVersions.priceMinor,
      currency: offerVersions.currency,
      priceCopySuppressed: offerVersions.priceCopySuppressed,
    })
    .from(offerVersions)
    .where(and(eq(offerVersions.id, offerVersionId), eq(offerVersions.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

export type OfferFacts = NonNullable<Awaited<ReturnType<typeof readOfferVersion>>>;

/**
 * evidence: the offer a product sells now: its approved version, else its newest version that
 * is not superseded (a draft waiting for approval). Null when it has none.
 */
export async function readLiveOffer(tx: Tx, workspaceId: string, productId: string): Promise<OfferFacts | null> {
  const [row] = await tx
    .select({ id: offerVersions.id })
    .from(offerVersions)
    .where(and(eq(offerVersions.workspaceId, workspaceId), eq(offerVersions.productId, productId), ne(offerVersions.status, 'superseded')))
    .orderBy(sql`case when ${offerVersions.status} = 'approved' then 0 else 1 end`, desc(offerVersions.versionNo))
    .limit(1);
  return row ? readOfferVersion(tx, workspaceId, row.id) : null;
}

/** evidence: product name, for link slugs and page titles. */
export async function readProduct(tx: Tx, workspaceId: string, productId: string) {
  const [row] = await tx
    .select({ id: products.id, name: products.name, slug: products.slug, status: products.status })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** evidence: the products of this workspace, for the landing page form. */
export async function readProducts(tx: Tx, workspaceId: string) {
  return tx
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(eq(products.workspaceId, workspaceId))
    .orderBy(products.name);
}

/** evidence: offer versions of this workspace (newest first), for the landing page form. */
export async function readOfferVersions(tx: Tx, workspaceId: string) {
  return tx
    .select({
      id: offerVersions.id,
      productId: offerVersions.productId,
      versionNo: offerVersions.versionNo,
      title: offerVersions.title,
      status: offerVersions.status,
    })
    .from(offerVersions)
    .where(eq(offerVersions.workspaceId, workspaceId))
    .orderBy(offerVersions.productId, offerVersions.versionNo);
}

/** evidence: review state of the claims a page version cites. */
export async function readClaims(tx: Tx, workspaceId: string, claimIds: string[]) {
  if (claimIds.length === 0) return [];
  return tx
    .select({ id: claims.id, reviewStatus: claims.reviewStatus, disposition: claims.disposition, productId: claims.productId })
    .from(claims)
    .where(and(eq(claims.workspaceId, workspaceId), inArray(claims.id, claimIds)));
}

/** evidence/core: whether the sample images a page shows are approved for the public. */
export async function readAssets(tx: Tx, workspaceId: string, assetIds: string[]) {
  if (assetIds.length === 0) return [];
  return tx
    .select({ id: assets.id, publicOk: assets.publicOk, kind: assets.kind, label: assets.label, mime: assets.mime })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), inArray(assets.id, assetIds)));
}

/** evidence/core: public sample images of one product, offered on the landing page form. */
export async function readPublicAssetsOfProduct(tx: Tx, workspaceId: string, productId: string) {
  return tx
    .select({ id: assets.id, label: assets.label, kind: assets.kind, mime: assets.mime })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), eq(assets.productId, productId), eq(assets.publicOk, true)));
}

/** creative: campaign code and product, for link slugs and attribution. */
export async function readCampaign(tx: Tx, workspaceId: string, campaignId: string) {
  const [row] = await tx
    .select({ id: campaigns.id, code: campaigns.code, name: campaigns.name, productId: campaigns.productId })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

export async function readCampaigns(tx: Tx, workspaceId: string) {
  return tx
    .select({ id: campaigns.id, code: campaigns.code, name: campaigns.name })
    .from(campaigns)
    .where(eq(campaigns.workspaceId, workspaceId))
    .orderBy(campaigns.code);
}

/** creative: creative code, campaign and presenter, for link slugs and attribution. */
export async function readCreative(tx: Tx, workspaceId: string, creativeId: string) {
  const [row] = await tx
    .select({
      id: creatives.id,
      code: creatives.code,
      title: creatives.title,
      campaignId: creatives.campaignId,
      presenterVersionId: creatives.presenterVersionId,
      presenterId: presenterVersions.presenterId,
    })
    .from(creatives)
    .leftJoin(presenterVersions, eq(presenterVersions.id, creatives.presenterVersionId))
    .where(and(eq(creatives.id, creativeId), eq(creatives.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

export async function readCreatives(tx: Tx, workspaceId: string) {
  return tx
    .select({ id: creatives.id, code: creatives.code, title: creatives.title, campaignId: creatives.campaignId })
    .from(creatives)
    .where(eq(creatives.workspaceId, workspaceId))
    .orderBy(creatives.code);
}

/** distribution: the publication a link is placed in. */
export async function readPublication(tx: Tx, workspaceId: string, publicationId: string) {
  const [row] = await tx
    .select({
      id: publications.id,
      campaignId: publications.campaignId,
      creativeId: publications.creativeId,
      channel: publications.channel,
      placementCode: publications.placementCode,
    })
    .from(publications)
    .where(and(eq(publications.id, publicationId), eq(publications.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** commerce: paid time and test flag of an order (never the customer's details). */
export async function readOrder(tx: Tx, workspaceId: string, orderId: string) {
  const [row] = await tx
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      paidAt: orders.paidAt,
      isTest: orders.isTest,
      refundedMinor: orders.refundedMinor,
      amountMinor: orders.amountMinor,
      currency: orders.currency,
    })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** commerce: order facts for a set of orders (experiment results, unlinked list). */
export async function readOrders(tx: Tx, workspaceId: string, orderIds: string[]) {
  if (orderIds.length === 0) return [];
  return tx
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      paidAt: orders.paidAt,
      isTest: orders.isTest,
      refundedMinor: orders.refundedMinor,
      amountMinor: orders.amountMinor,
      currency: orders.currency,
    })
    .from(orders)
    .where(and(eq(orders.workspaceId, workspaceId), inArray(orders.id, orderIds)));
}
