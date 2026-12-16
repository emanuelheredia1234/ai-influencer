/**
 * Read-only queries on other domains' tables, kept in one place so the coupling is visible.
 *
 * - products (evidence): the name of a concept's product, for the anonymous sample page.
 *   evidence's `getProduct` requires a workspace member (viewer), and a visitor of the private
 *   sample page is not one.
 *
 * Nothing here writes.
 */
import { and, eq } from 'drizzle-orm';
import { products } from '@/db/schema';
import type { Ctx } from '@/server/core';

/** Name of a product of this workspace, or null. Works for public contexts. */
export async function readProductName(ctx: Ctx, productId: string): Promise<string | null> {
  const rows = await ctx.db((tx) =>
    tx
      .select({ name: products.name })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return rows[0]?.name ?? null;
}
