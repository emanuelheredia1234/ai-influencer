/** Choices for the console forms (links, pages, tests). Read-only. */
import { and, asc, eq } from 'drizzle-orm';
import { landingPageVersions, landingPages } from '@/db/schema';
import { requireRole, type Ctx } from '@/server/core';
import { readCampaigns, readCreatives, readOfferVersions, readProducts, readPublicAssetsOfProduct } from './external-reads';

export interface FormOptions {
  campaigns: { id: string; code: string; name: string }[];
  creatives: { id: string; code: string; title: string; campaignId: string }[];
  products: { id: string; name: string }[];
  offerVersions: { id: string; productId: string; versionNo: number; title: string; status: string }[];
  pages: { id: string; slug: string; status: string; currentVersionId: string | null }[];
  versions: { id: string; landingPageId: string; label: string; versionNo: number; status: string }[];
}

export async function trafficFormOptions(ctx: Ctx): Promise<FormOptions> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    // One query at a time: a transaction is one connection.
    const campaigns = await readCampaigns(tx, ctx.workspaceId);
    const creatives = await readCreatives(tx, ctx.workspaceId);
    const products = await readProducts(tx, ctx.workspaceId);
    const offerVersions = await readOfferVersions(tx, ctx.workspaceId);
    const pages = await tx
      .select({ id: landingPages.id, slug: landingPages.slug, status: landingPages.status, currentVersionId: landingPages.currentVersionId })
      .from(landingPages)
      .where(eq(landingPages.workspaceId, ctx.workspaceId))
      .orderBy(asc(landingPages.slug));
    const versions = await tx
      .select({
        id: landingPageVersions.id,
        landingPageId: landingPageVersions.landingPageId,
        label: landingPageVersions.label,
        versionNo: landingPageVersions.versionNo,
        status: landingPageVersions.status,
      })
      .from(landingPageVersions)
      .where(eq(landingPageVersions.workspaceId, ctx.workspaceId))
      .orderBy(asc(landingPageVersions.landingPageId), asc(landingPageVersions.versionNo));
    return { campaigns, creatives, products, offerVersions, pages, versions };
  });
}

/** Sample images of a product that are approved for public pages. */
export async function publicSamplesOfProduct(ctx: Ctx, productId: string) {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) => readPublicAssetsOfProduct(tx, ctx.workspaceId, productId));
}

/** The page a version belongs to (for building preview links). */
export async function pageOfVersion(ctx: Ctx, versionId: string) {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select({ pageId: landingPageVersions.landingPageId })
      .from(landingPageVersions)
      .where(and(eq(landingPageVersions.id, versionId), eq(landingPageVersions.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return row?.pageId ?? null;
}
