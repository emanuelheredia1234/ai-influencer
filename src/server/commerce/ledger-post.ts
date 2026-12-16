/** Idempotent ledger postings (REQUIREMENTS B4, O5, O9). Every entry has a dedupe key. */
import { sql } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { ledgerEntries } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { newId } from '@/lib/ids';
import { periodOf } from '@/lib/time';
import type { Ctx } from '@/server/core';

export type LedgerKind = (typeof ledgerEntries.$inferInsert)['kind'];

export interface Posting {
  kind: LedgerKind;
  amountMinor: number;
  currency: string;
  occurredAt: Date;
  label: EvidenceLabel;
  dedupeKey: string;
  memo: string;
  orderId?: string | null;
  refundId?: string | null;
  productId?: string | null;
  campaignId?: string | null;
  creativeId?: string | null;
  presenterId?: string | null;
  isDemo?: boolean;
}

/**
 * Insert-or-find on (workspace, dedupe key). With `update` the existing entry follows the new
 * amount and label (a modeled fee replaced by the provider's observed fee): still one entry.
 * Returns true when a new entry was written.
 */
export async function postLedger(tx: Tx, ctx: Ctx, posting: Posting, opts: { update?: boolean } = {}): Promise<boolean> {
  const values: typeof ledgerEntries.$inferInsert = {
    id: newId('ledgerEntry'),
    workspaceId: ctx.workspaceId,
    occurredAt: posting.occurredAt,
    period: periodOf(posting.occurredAt, ctx.workspace.settings.timezone),
    kind: posting.kind,
    amountMinor: posting.amountMinor,
    currency: posting.currency.toUpperCase(),
    label: posting.label,
    orderId: posting.orderId ?? null,
    refundId: posting.refundId ?? null,
    productId: posting.productId ?? null,
    campaignId: posting.campaignId ?? null,
    creativeId: posting.creativeId ?? null,
    presenterId: posting.presenterId ?? null,
    memo: posting.memo,
    dedupeKey: posting.dedupeKey,
    isDemo: posting.isDemo ?? ctx.workspace.isDemo,
    createdAt: ctx.now(),
  };
  const target = [ledgerEntries.workspaceId, ledgerEntries.dedupeKey];
  const rows = opts.update
    ? await tx
        .insert(ledgerEntries)
        .values(values)
        .onConflictDoUpdate({
          target,
          set: { amountMinor: sql`excluded.amount_minor`, label: sql`excluded.label`, memo: sql`excluded.memo` },
          setWhere: sql`${ledgerEntries.amountMinor} <> excluded.amount_minor or ${ledgerEntries.label} <> excluded.label`,
        })
        .returning({ id: ledgerEntries.id, createdAt: ledgerEntries.createdAt })
    : await tx.insert(ledgerEntries).values(values).onConflictDoNothing({ target }).returning({ id: ledgerEntries.id, createdAt: ledgerEntries.createdAt });
  return rows.some((r) => r.id === values.id);
}
