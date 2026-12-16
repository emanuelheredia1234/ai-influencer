import { and, desc, eq, sql } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { attentionItems } from '@/db/schema';
import type { AttentionKind } from '@/db/types';
import { newId } from '@/lib/ids';
import { actorLabel, assertCanWrite, requireRole, type Ctx } from './context';

export type AttentionItem = typeof attentionItems.$inferSelect;

export interface AttentionInput {
  kind: AttentionKind;
  /** Machine code, e.g. `price_mismatch`, `job_failed`, `approval_request`. */
  code: string;
  title: string;
  body: string;
  /** The one action offered on the row, e.g. "Review evidence". */
  actionLabel: string;
  actionHref: string;
  /** One item per key. Raising the same key again replaces the text. */
  dedupeKey: string;
  subjectType?: string | null;
  subjectId?: string | null;
  campaignId?: string | null;
  productId?: string | null;
}

/**
 * Raise or refresh an item in the owner's queue (REQUIREMENTS §19). Idempotent on `dedupeKey`.
 *
 * A resolved item is reopened, because the condition has come back. An item the owner
 * dismissed stays dismissed while its text is unchanged, so a recurring check cannot keep
 * putting the same note back. A `held` item always reopens: a stop must reach a person.
 */
export async function upsertAttention(ctx: Ctx, input: AttentionInput): Promise<AttentionItem> {
  return ctx.db((tx) => upsertAttentionIn(tx, { workspaceId: ctx.workspaceId, now: ctx.now() }, input));
}

/**
 * `upsertAttention` on a transaction the caller already holds. Only for core code that works
 * in the system scope (the job queue closing out a job); domains call `upsertAttention`.
 */
export async function upsertAttentionIn(
  tx: Tx,
  base: { workspaceId: string; now: Date },
  input: AttentionInput,
): Promise<AttentionItem> {
  const staysDismissed = sql`${attentionItems.status} = 'dismissed' and excluded.kind <> 'held'
    and ${attentionItems.title} = excluded.title and ${attentionItems.body} = excluded.body`;
  const [row] = await tx
    .insert(attentionItems)
    .values({
      id: newId('attention'),
      workspaceId: base.workspaceId,
      kind: input.kind,
      code: input.code,
      title: input.title,
      body: input.body,
      actionLabel: input.actionLabel,
      actionHref: input.actionHref,
      subjectType: input.subjectType ?? null,
      subjectId: input.subjectId ?? null,
      campaignId: input.campaignId ?? null,
      productId: input.productId ?? null,
      dedupeKey: input.dedupeKey,
      status: 'open',
      createdAt: base.now,
      updatedAt: base.now,
    })
    .onConflictDoUpdate({
      target: [attentionItems.workspaceId, attentionItems.dedupeKey],
      set: {
        kind: sql`excluded.kind`,
        code: sql`excluded.code`,
        title: sql`excluded.title`,
        body: sql`excluded.body`,
        actionLabel: sql`excluded.action_label`,
        actionHref: sql`excluded.action_href`,
        subjectType: sql`excluded.subject_type`,
        subjectId: sql`excluded.subject_id`,
        campaignId: sql`excluded.campaign_id`,
        productId: sql`excluded.product_id`,
        updatedAt: sql`excluded.updated_at`,
        status: sql`case when ${staysDismissed} then 'dismissed' else 'open' end`,
        resolvedAt: sql`case when ${staysDismissed} then ${attentionItems.resolvedAt} else null end`,
        resolvedBy: sql`case when ${staysDismissed} then ${attentionItems.resolvedBy} else null end`,
      },
    })
    .returning();
  return row!;
}

/** Close the open item with this key, if there is one. Returns it, or null. */
export async function resolveAttention(
  ctx: Ctx,
  dedupeKey: string,
  status: 'resolved' | 'dismissed' = 'resolved',
): Promise<AttentionItem | null> {
  // Closing an item can take a stop out of the owner's sight; raising one is open to anyone.
  assertCanWrite(ctx);
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(attentionItems)
      .set({ status, resolvedAt: now, resolvedBy: actorLabel(ctx), updatedAt: now })
      .where(
        and(
          eq(attentionItems.workspaceId, ctx.workspaceId),
          eq(attentionItems.dedupeKey, dedupeKey),
          eq(attentionItems.status, 'open'),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/** Close one item by id (the queue's "dismiss" button). Editors and owners only. */
export async function resolveAttentionById(
  ctx: Ctx,
  attentionId: string,
  status: 'resolved' | 'dismissed' = 'dismissed',
): Promise<AttentionItem | null> {
  requireRole(ctx, 'editor');
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(attentionItems)
      .set({ status, resolvedAt: now, resolvedBy: actorLabel(ctx), updatedAt: now })
      .where(
        and(
          eq(attentionItems.workspaceId, ctx.workspaceId),
          eq(attentionItems.id, attentionId),
          eq(attentionItems.status, 'open'),
        ),
      )
      .returning();
    return row ?? null;
  });
}

export interface AttentionFilters {
  /** Default `open`. */
  status?: 'open' | 'resolved' | 'dismissed' | 'all';
  kind?: AttentionKind;
  campaignId?: string;
  productId?: string;
  /** Default 50, at most 200. */
  limit?: number;
}

/** Held first, then review, done and info; newest first within a kind. */
export async function listAttention(ctx: Ctx, filters: AttentionFilters = {}): Promise<AttentionItem[]> {
  requireRole(ctx, 'viewer');
  const status = filters.status ?? 'open';
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 50)), 200);
  return ctx.db((tx) => {
    const conditions = [eq(attentionItems.workspaceId, ctx.workspaceId)];
    if (status !== 'all') conditions.push(eq(attentionItems.status, status));
    if (filters.kind) conditions.push(eq(attentionItems.kind, filters.kind));
    if (filters.campaignId) conditions.push(eq(attentionItems.campaignId, filters.campaignId));
    if (filters.productId) conditions.push(eq(attentionItems.productId, filters.productId));
    return tx
      .select()
      .from(attentionItems)
      .where(and(...conditions))
      .orderBy(
        sql`case ${attentionItems.kind} when 'held' then 0 when 'review' then 1 when 'done' then 2 else 3 end`,
        desc(attentionItems.updatedAt),
        desc(attentionItems.id),
      )
      .limit(limit);
  });
}

/** Open items per kind, for the queue header and the navigation badge. */
export async function countOpenAttention(ctx: Ctx): Promise<Record<AttentionKind, number>> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select({ kind: attentionItems.kind, count: sql<number>`count(*)::int` })
      .from(attentionItems)
      .where(and(eq(attentionItems.workspaceId, ctx.workspaceId), eq(attentionItems.status, 'open')))
      .groupBy(attentionItems.kind),
  );
  const counts: Record<AttentionKind, number> = { held: 0, review: 0, done: 0, info: 0 };
  for (const row of rows) counts[row.kind] = Number(row.count);
  return counts;
}
