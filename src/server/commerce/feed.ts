/**
 * Seller and affiliate feeds (REQUIREMENTS O9, A2).
 *
 * A connected seller stays responsible for its own checkout and delivery. The studio receives
 * a report (a CSV upload by the owner, or a `feed.import` job) and keeps pending, approved and
 * reversed records separate, one per seller reference. Approved commission is recognized as
 * revenue; a later reversal is preserved as its own ledger entry, never by erasing the first.
 *
 * Only the columns below are read. Anything else in a report (names, emails, addresses) is
 * dropped on parse and never stored.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { sellerFeedRecords } from '@/db/schema';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney, MAX_MINOR_AMOUNT, parseMoney } from '@/lib/money';
import { assertCanWrite, logActivity, requireRole, type Ctx } from '@/server/core';
import { readLinksByIdOrSlug, readProductNames } from './external-reads';
import { postLedger } from './ledger-post';

export type FeedRecordStatus = 'pending' | 'approved' | 'reversed';

export const feedRecordSchema = z.object({
  referenceId: z
    .string()
    .trim()
    .min(1, 'A reference is required.')
    .max(120)
    .regex(/^[A-Za-z0-9._:#/-]+$/, 'A reference may contain letters, digits and . _ : # / - only.'),
  status: z.enum(['pending', 'approved', 'reversed']),
  amountMinor: z.number().int().min(0).max(MAX_MINOR_AMOUNT),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/, 'Currency is a three-letter code.')
    .transform((c) => c.toUpperCase()),
  occurredAt: z.date(),
  kind: z.enum(['order', 'commission']).default('commission'),
  /** Our link id or slug, when the seller passed it through. */
  linkRef: z.string().trim().max(100).nullish(),
});

export type FeedRecordInput = z.input<typeof feedRecordSchema>;

export interface FeedParseResult {
  records: z.output<typeof feedRecordSchema>[];
  errors: { line: number; message: string }[];
}

const STATUS_WORDS: Record<string, FeedRecordStatus> = {
  pending: 'pending',
  open: 'pending',
  new: 'pending',
  approved: 'approved',
  confirmed: 'approved',
  locked: 'approved',
  paid: 'approved',
  complete: 'approved',
  completed: 'approved',
  reversed: 'reversed',
  reversal: 'reversed',
  declined: 'reversed',
  rejected: 'reversed',
  void: 'reversed',
  voided: 'reversed',
  refunded: 'reversed',
  cancelled: 'reversed',
  canceled: 'reversed',
};

const COLUMN_ALIASES: Record<string, string[]> = {
  referenceId: ['reference_id', 'reference', 'ref', 'order_id', 'order', 'transaction_id', 'commission_id', 'id'],
  status: ['status', 'state'],
  amount: ['amount', 'commission', 'commission_amount', 'value', 'total'],
  currency: ['currency', 'currency_code'],
  occurredAt: ['occurred_at', 'date', 'order_date', 'created_at', 'transaction_date'],
  kind: ['kind', 'type', 'record_type'],
  linkRef: ['link_id', 'link', 'sub_id', 'subid', 'tracking_id'],
};

/** RFC 4180-style CSV: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const MAX_FEED_BYTES = 1024 * 1024;
const MAX_FEED_ROWS = 5000;

/** Read a seller report. Unknown columns are ignored; each bad row is reported by line. */
export function parseSellerFeedCsv(text: string, defaultCurrency = 'USD'): FeedParseResult {
  if (text.length > MAX_FEED_BYTES) throw new ValidationError('The report is larger than 1 MB. Split it by month.');
  const rows = parseCsv(text.replace(/^﻿/, ''));
  if (rows.length === 0) throw new ValidationError('The report is empty.');
  if (rows.length - 1 > MAX_FEED_ROWS) throw new ValidationError(`The report has more than ${MAX_FEED_ROWS} rows. Split it by month.`);
  const header = rows[0]!.map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const col = (name: string) => header.findIndex((h) => COLUMN_ALIASES[name]!.includes(h));
  const idx = {
    referenceId: col('referenceId'),
    status: col('status'),
    amount: col('amount'),
    currency: col('currency'),
    occurredAt: col('occurredAt'),
    kind: col('kind'),
    linkRef: col('linkRef'),
  };
  const missing = (['referenceId', 'status', 'amount', 'occurredAt'] as const).filter((k) => idx[k] < 0);
  if (missing.length > 0) {
    throw new ValidationError(
      `The report needs these columns: reference_id, status, amount, date (missing: ${missing.join(', ')}). Optional: currency, kind, link_id.`,
    );
  }
  const records: FeedParseResult['records'] = [];
  const errors: FeedParseResult['errors'] = [];
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const cell = (k: keyof typeof idx) => (idx[k] >= 0 ? (cells[idx[k]] ?? '').trim() : '');
    const currency = (cell('currency') || defaultCurrency).toUpperCase();
    const status = STATUS_WORDS[cell('status').toLowerCase()];
    if (!status) {
      errors.push({ line, message: `Unknown status "${cell('status').slice(0, 30)}". Use pending, approved or reversed.` });
      return;
    }
    const amountMinor = parseMoney(cell('amount'), currency);
    if (amountMinor === null || amountMinor < 0) {
      errors.push({ line, message: 'The amount is not a positive number.' });
      return;
    }
    const dateText = cell('occurredAt');
    // A bare date is that calendar day: noon UTC keeps it on the same day in every time zone.
    const at = new Date(/^\d{4}-\d{2}-\d{2}$/.test(dateText) ? `${dateText}T12:00:00Z` : dateText);
    if (Number.isNaN(at.getTime())) {
      errors.push({ line, message: 'The date is not readable. Use YYYY-MM-DD.' });
      return;
    }
    const kindWord = cell('kind').toLowerCase();
    const parsed = feedRecordSchema.safeParse({
      referenceId: cell('referenceId'),
      status,
      amountMinor,
      currency,
      occurredAt: at,
      kind: kindWord === 'order' || kindWord === 'sale' ? 'order' : 'commission',
      linkRef: cell('linkRef') || null,
    });
    if (!parsed.success) {
      errors.push({ line, message: parsed.error.issues[0]?.message ?? 'The row is not valid.' });
      return;
    }
    records.push(parsed.data);
  });
  return { records, errors };
}

const RANK: Record<FeedRecordStatus, number> = { pending: 0, approved: 1, reversed: 2 };

export interface FeedImportResult {
  productId: string;
  created: number;
  updated: number;
  unchanged: number;
  approvedMinor: Record<string, number>;
  reversedMinor: Record<string, number>;
}

/**
 * Store a batch of seller records for one product and post the ledger entries they imply.
 * Owner uploads and `feed.import` jobs share it. Idempotent: the same report imported twice
 * changes nothing; a status never moves backwards (a reversal stays reversed).
 */
export async function importSellerFeed(
  ctx: Ctx,
  input: { productId: string; records: FeedRecordInput[]; connectedAccountId?: string | null; source: 'upload' | 'job' },
): Promise<FeedImportResult> {
  if (input.source === 'upload') requireRole(ctx, 'owner');
  else assertCanWrite(ctx);
  const records = z.array(feedRecordSchema).max(MAX_FEED_ROWS).parse(input.records);
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const [product] = await readProductNames(tx, ctx.workspaceId, [input.productId]);
    if (!product) throw new NotFoundError('Product');
    const linkRefs = [...new Set(records.map((r) => r.linkRef).filter((r): r is string => Boolean(r)))];
    const linkRows = await readLinksByIdOrSlug(tx, ctx.workspaceId, linkRefs);
    const linkOf = (ref: string | null | undefined) => (ref ? (linkRows.find((l) => l.id === ref || l.slug === ref)?.id ?? null) : null);

    const result: FeedImportResult = { productId: product.id, created: 0, updated: 0, unchanged: 0, approvedMinor: {}, reversedMinor: {} };
    const add = (bucket: Record<string, number>, currency: string, amount: number) => {
      bucket[currency] = (bucket[currency] ?? 0) + amount;
    };

    for (const record of records) {
      const where = and(
        eq(sellerFeedRecords.workspaceId, ctx.workspaceId),
        eq(sellerFeedRecords.productId, product.id),
        eq(sellerFeedRecords.referenceId, record.referenceId),
      );
      const [existing] = await tx.select().from(sellerFeedRecords).where(where).for('update').limit(1);
      const raw = {
        reference_id: record.referenceId,
        status: record.status,
        amount_minor: record.amountMinor,
        currency: record.currency,
        occurred_at: record.occurredAt.toISOString(),
        kind: record.kind,
      };
      let row: typeof sellerFeedRecords.$inferSelect;
      let previous: FeedRecordStatus | null = null;
      if (!existing) {
        const [inserted] = await tx
          .insert(sellerFeedRecords)
          .values({
            id: newId('sellerFeedRecord'),
            workspaceId: ctx.workspaceId,
            connectedAccountId: input.connectedAccountId ?? null,
            productId: product.id,
            referenceId: record.referenceId,
            linkId: linkOf(record.linkRef),
            kind: record.kind,
            status: record.status,
            amountMinor: record.amountMinor,
            currency: record.currency,
            occurredAt: record.occurredAt,
            raw,
            importedAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning();
        if (!inserted) continue;
        row = inserted;
        result.created++;
      } else {
        previous = existing.status;
        // Never move backwards: an old report cannot un-approve or un-reverse a record.
        const status = RANK[record.status] > RANK[existing.status] ? record.status : existing.status;
        if (status === existing.status && record.amountMinor === existing.amountMinor) {
          result.unchanged++;
          row = existing;
        } else {
          const [updated] = await tx
            .update(sellerFeedRecords)
            .set({
              status,
              amountMinor: existing.status === 'pending' ? record.amountMinor : existing.amountMinor,
              linkId: existing.linkId ?? linkOf(record.linkRef),
              raw,
              importedAt: now,
              updatedAt: now,
            })
            .where(eq(sellerFeedRecords.id, existing.id))
            .returning();
          row = updated!;
          result.updated++;
        }
      }

      const common = { productId: product.id, isDemo: ctx.workspace.isDemo };
      const label = 'self_reported' as const;
      const wasApproved = previous === 'approved' || (previous === null && row.status === 'approved');
      if (row.status === 'approved' || (row.status === 'reversed' && previous === 'approved')) {
        const posted = await postLedger(tx, ctx, {
          ...common,
          kind: row.kind === 'order' ? 'sale' : 'commission',
          amountMinor: row.amountMinor,
          currency: row.currency,
          occurredAt: row.occurredAt,
          label,
          dedupeKey: `${row.kind === 'order' ? 'feed_sale' : 'commission'}:${row.id}`,
          memo: `${row.kind === 'order' ? 'Seller-reported order' : 'Approved commission'} ${row.referenceId}`,
        });
        if (posted) add(result.approvedMinor, row.currency, row.amountMinor);
      }
      if (row.status === 'reversed' && (wasApproved || previous === 'approved')) {
        const posted = await postLedger(tx, ctx, {
          ...common,
          kind: row.kind === 'order' ? 'refund' : 'commission_reversal',
          amountMinor: -row.amountMinor,
          currency: row.currency,
          occurredAt: now,
          label,
          dedupeKey: `${row.kind === 'order' ? 'feed_reversal' : 'commission_reversal'}:${row.id}`,
          memo: `Reversed ${row.kind === 'order' ? 'order' : 'commission'} ${row.referenceId}`,
        });
        if (posted) add(result.reversedMinor, row.currency, row.amountMinor);
      }
    }

    const money = (bucket: Record<string, number>) =>
      Object.entries(bucket)
        .map(([c, m]) => formatMoney(m, c))
        .join(', ') || 'nothing';
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'feed.imported',
      summary: `Seller report for ${product.name}: ${result.created} new, ${result.updated} updated, ${result.unchanged} unchanged. Recognized ${money(result.approvedMinor)}; reversals ${money(result.reversedMinor)}.`,
      subjectType: 'product',
      subjectId: product.id,
      productId: product.id,
      detail: { source: input.source, created: result.created, updated: result.updated, unchanged: result.unchanged },
    });
    return result;
  });
}

export interface FeedRecordSummary {
  productId: string;
  currency: string;
  pending: { count: number; amountMinor: number };
  approved: { count: number; amountMinor: number };
  reversed: { count: number; amountMinor: number };
  unassigned: number;
}

/** Seller records grouped by product, currency and status (pending, approved, reversed kept apart). */
export async function sellerFeedSummary(ctx: Ctx): Promise<FeedRecordSummary[]> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) => tx.select().from(sellerFeedRecords).where(eq(sellerFeedRecords.workspaceId, ctx.workspaceId)));
  const map = new Map<string, FeedRecordSummary>();
  for (const r of rows) {
    const key = `${r.productId}|${r.currency}`;
    const entry =
      map.get(key) ??
      ({
        productId: r.productId,
        currency: r.currency,
        pending: { count: 0, amountMinor: 0 },
        approved: { count: 0, amountMinor: 0 },
        reversed: { count: 0, amountMinor: 0 },
        unassigned: 0,
      } satisfies FeedRecordSummary);
    entry[r.status].count++;
    entry[r.status].amountMinor += r.amountMinor;
    if (!r.linkId) entry.unassigned++;
    map.set(key, entry);
  }
  return [...map.values()];
}
