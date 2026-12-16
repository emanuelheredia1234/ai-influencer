/**
 * Read-only lookups of other domains' tables (evidence, traffic, core assets).
 *
 * Checkout must resolve the product, the offer version, the price and the currency on the
 * server from the landing page version the buyer saw, and fulfilment needs the product's
 * private deliverable. These reads stay here, in one place, where the coupling is visible:
 * they run on the caller's transaction (`tx`), often in public checkout, webhook and system
 * contexts, where evidence `getProduct` and traffic `getLink` / `listLinks` (which require a
 * workspace member and open their own `ctx.db`) cannot be used, and they need a few columns
 * for a batch of ids that no export offers. Every function is a SELECT filtered by workspace
 * id (except `findWorkspaceOfLandingVersion`, the one cross-workspace lookup checkout needs
 * to resolve its workspace, which runs in a system scope). Nothing in this file writes.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { clicks, landingPageVersions, landingPages, links, offerVersions, products } from '@/db/schema';

/** traffic (system scope): the workspace that owns a landing page version, or null. */
export async function findWorkspaceOfLandingVersion(tx: Tx, landingPageVersionId: string): Promise<string | null> {
  const [row] = await tx
    .select({ workspaceId: landingPageVersions.workspaceId })
    .from(landingPageVersions)
    .where(eq(landingPageVersions.id, landingPageVersionId))
    .limit(1);
  return row?.workspaceId ?? null;
}

/**
 * traffic + evidence: everything checkout needs to price an order, from the version the
 * buyer saw: the page, its offer version and the product.
 */
export async function readCheckoutTarget(tx: Tx, workspaceId: string, landingPageVersionId: string) {
  const [row] = await tx
    .select({
      version: {
        id: landingPageVersions.id,
        status: landingPageVersions.status,
        label: landingPageVersions.label,
        landingPageId: landingPageVersions.landingPageId,
        offerVersionId: landingPageVersions.offerVersionId,
      },
      page: {
        id: landingPages.id,
        slug: landingPages.slug,
        status: landingPages.status,
        productId: landingPages.productId,
        offerVersionId: landingPages.offerVersionId,
      },
    })
    .from(landingPageVersions)
    .innerJoin(landingPages, and(eq(landingPages.id, landingPageVersions.landingPageId), eq(landingPages.workspaceId, landingPageVersions.workspaceId)))
    .where(and(eq(landingPageVersions.id, landingPageVersionId), eq(landingPageVersions.workspaceId, workspaceId)))
    .limit(1);
  if (!row) return null;
  // The offer the buyer's version sells (null on older versions: the page's offer).
  const offer = await readOffer(tx, workspaceId, row.version.offerVersionId ?? row.page.offerVersionId);
  const product = await readProduct(tx, workspaceId, row.page.productId);
  return { ...row, offer, product };
}

/** evidence: price facts of one offer version. */
export async function readOffer(tx: Tx, workspaceId: string, offerVersionId: string) {
  const [row] = await tx
    .select({
      id: offerVersions.id,
      productId: offerVersions.productId,
      status: offerVersions.status,
      title: offerVersions.title,
      priceMinor: offerVersions.priceMinor,
      currency: offerVersions.currency,
      priceCopySuppressed: offerVersions.priceCopySuppressed,
    })
    .from(offerVersions)
    .where(and(eq(offerVersions.id, offerVersionId), eq(offerVersions.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** evidence: product name, status and the private file delivered to buyers. */
export async function readProduct(tx: Tx, workspaceId: string, productId: string) {
  const [row] = await tx
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      status: products.status,
      deliverableAssetId: products.deliverableAssetId,
      isDemo: products.isDemo,
    })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** evidence: names of several products (order lists, feed import form). */
export async function readProductNames(tx: Tx, workspaceId: string, productIds?: string[]) {
  if (productIds && productIds.length === 0) return [];
  const conditions = [eq(products.workspaceId, workspaceId)];
  if (productIds) conditions.push(inArray(products.id, productIds));
  return tx
    .select({ id: products.id, name: products.name })
    .from(products)
    .where(and(...conditions))
    .orderBy(products.name);
}

/** traffic: the link (and its campaign and creative) behind a bound click. Opaque ids only. */
export async function readClickLink(tx: Tx, workspaceId: string, clickId: string) {
  const [row] = await tx
    .select({ linkId: links.id, code: links.code, campaignId: links.campaignId, creativeId: links.creativeId })
    .from(clicks)
    .innerJoin(links, and(eq(links.id, clicks.linkId), eq(links.workspaceId, clicks.workspaceId)))
    .where(and(eq(clicks.id, clickId), eq(clicks.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** traffic: short codes (e.g. L1) of links, for order lists and traces. */
export async function readLinkCodes(tx: Tx, workspaceId: string, linkIds: string[]) {
  if (linkIds.length === 0) return [];
  return tx
    .select({ id: links.id, code: links.code, slug: links.slug })
    .from(links)
    .where(and(eq(links.workspaceId, workspaceId), inArray(links.id, linkIds)));
}

/** traffic: link ids or slugs named in a seller feed, resolved to this workspace's links. */
export async function readLinksByIdOrSlug(tx: Tx, workspaceId: string, refs: string[]) {
  if (refs.length === 0) return [];
  const byId = await tx
    .select({ id: links.id, slug: links.slug })
    .from(links)
    .where(and(eq(links.workspaceId, workspaceId), inArray(links.id, refs)));
  const bySlug = await tx
    .select({ id: links.id, slug: links.slug })
    .from(links)
    .where(and(eq(links.workspaceId, workspaceId), inArray(links.slug, refs)));
  return [...byId, ...bySlug];
}
