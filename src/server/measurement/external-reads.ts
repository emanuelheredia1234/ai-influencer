/**
 * Read-only lookups of other domains' tables.
 *
 * Measurement is pure aggregation over the other domains and reads them through their exports
 * (commerce `monthPostings` / `creativeOrderCounts` / `salesSummary`, creative `listCampaigns`
 * / `listCreatives` / `listPresenters`, distribution `viewsByCreative`). What is left here has
 * no equivalent export yet, in one place so the coupling is visible:
 *
 * - evidence: products whose live offer is held. `listProducts` reports one current offer per
 *   product (the approved one when there is one), so a held draft next to an approved version
 *   would be missed, and archived products are left out.
 *
 * Every query is a SELECT inside the caller's workspace scope, filtered by workspace id.
 * Nothing in this file writes. When the owner exports an equivalent, replace the read.
 */
import { and, asc, desc, eq, ne, or } from 'drizzle-orm';
import { offerVersions } from '@/db/schema';
import type { Ctx } from '@/server/core';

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
