/**
 * Read-only lookups of tables the creative domain does not own.
 *
 * Export packages are stored as assets of kind `export` (through core `createAsset`), with the
 * creative, render and revision they belong to in `meta`. Core exports `getAsset` by id but no
 * way to list assets by their meta, so the list is read here. Every query is a SELECT inside
 * the caller's workspace transaction, filtered by workspace id. Nothing in this file writes.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { assets } from '@/db/schema';
import type { Ctx } from '@/server/core';

/** core storage (`assets`, schema in evidence.ts): export packages of one creative, newest first. */
export async function readExportAssets(ctx: Ctx, creativeId: string) {
  return ctx.db((tx) =>
    tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.kind, 'export'), sql`${assets.meta}->>'creativeId' = ${creativeId}`))
      .orderBy(desc(assets.createdAt))
      .limit(50),
  );
}
