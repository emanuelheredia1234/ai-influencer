/**
 * Read-only queries the distribution domain makes on other domains' tables, in one place so the
 * coupling is visible. Nothing here writes.
 *
 * - creative `campaigns`: the product of a campaign, for `productId` on activity entries and
 *   attention items (getCampaign returns a whole campaign detail; this needs one column, also
 *   from job and webhook contexts).
 * - creative `creatives`: code and title of creatives, for labels in publication lists.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { campaigns, creatives } from '@/db/schema';
import type { Ctx } from '@/server/core';

export async function readCampaignProductId(ctx: Ctx, campaignId: string): Promise<string | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ productId: campaigns.productId })
      .from(campaigns)
      .where(and(eq(campaigns.workspaceId, ctx.workspaceId), eq(campaigns.id, campaignId)))
      .limit(1),
  );
  return row?.productId ?? null;
}

export interface CreativeLabel {
  id: string;
  code: string;
  title: string;
  campaignId: string;
  campaignCode: string;
  campaignName: string;
}

export async function readCreativeLabels(ctx: Ctx, creativeIds: string[]): Promise<Map<string, CreativeLabel>> {
  const ids = [...new Set(creativeIds)];
  if (ids.length === 0) return new Map();
  const rows = await ctx.db((tx) =>
    tx
      .select({
        id: creatives.id,
        code: creatives.code,
        title: creatives.title,
        campaignId: creatives.campaignId,
        campaignCode: campaigns.code,
        campaignName: campaigns.name,
      })
      .from(creatives)
      .innerJoin(campaigns, and(eq(campaigns.id, creatives.campaignId), eq(campaigns.workspaceId, creatives.workspaceId)))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), inArray(creatives.id, ids))),
  );
  return new Map(rows.map((r) => [r.id, r]));
}
