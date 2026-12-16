/**
 * Request evidence (REQUIREMENTS N1): permitted comments, support questions and survey
 * responses, imported by paste or CSV. Names and contact details are removed before the text
 * is stored (redact.ts); the original is kept only when the owner opts in, as a private file.
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requestEvidence } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { createAsset, logActivity, requireRole, type Ctx } from '@/server/core';
import { parseCsv } from '@/server/commerce';
import { redactText, type RedactionKind } from './redact';
import { groupRequests, type GroupResult } from './themes';
import { REQUEST_KINDS, type RequestEvidence, type RequestKind } from './types';

export const MAX_REQUESTS_PER_IMPORT = 500;
export const MAX_REQUEST_CHARS = 4000;

/** Stored in place of the text of an item nobody gave permission to analyse. */
export const NOT_PERMITTED_TEXT = 'Not analysed: there is no permission to use this request.';

const itemSchema = z.object({
  text: z.string().trim().min(1, 'A request is empty.').max(MAX_REQUEST_CHARS, `Keep each request under ${MAX_REQUEST_CHARS} characters.`),
  kind: z.enum(REQUEST_KINDS).default('comment'),
  sourceLabel: z.string().trim().max(120).default(''),
  permitted: z.boolean(),
  /** The author's name, if the export has one. Used only to remove it from the text; never stored. */
  name: z.string().trim().max(200).optional(),
});

export type RequestItemInput = z.input<typeof itemSchema>;

const defaultsSchema = z.object({
  kind: z.enum(REQUEST_KINDS).default('comment'),
  sourceLabel: z.string().trim().max(120).default(''),
  permitted: z.boolean().default(false),
});

const importSchema = z.object({
  items: z.array(itemSchema).max(MAX_REQUESTS_PER_IMPORT).default([]),
  pasted: z.string().max(400_000).optional(),
  csv: z.string().max(2_000_000).optional(),
  defaults: defaultsSchema.default({ kind: 'comment', sourceLabel: '', permitted: false }),
  /** Keep the unredacted text as a private file (owner only). Default false. */
  keepOriginals: z.boolean().default(false),
  /** Group new requests into themes right after the import. Default true. */
  group: z.boolean().default(true),
});

export type ImportRequestsInput = z.input<typeof importSchema>;

export interface ImportRequestsResult {
  imported: number;
  duplicates: number;
  notPermitted: number;
  /** How many names, emails, phone numbers… were removed, by kind. Never the values. */
  removed: Record<RedactionKind, number>;
  originalsAssetId: string | null;
  grouping: GroupResult | null;
}

/** Split pasted text into requests: blank lines separate items; without blank lines, each line is one. */
export function splitPasted(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const blocks = /\n\s*\n/.test(normalized) ? normalized.split(/\n\s*\n/) : normalized.split('\n');
  return blocks.map((b) => b.trim()).filter(Boolean);
}

const TRUE_WORDS = new Set(['yes', 'y', 'true', '1', 'permitted', 'allowed', 'ok']);
const FALSE_WORDS = new Set(['no', 'n', 'false', '0', 'not permitted', 'denied']);

/**
 * Rows of a CSV export. A header row is required; recognised columns: text (or comment,
 * question, response, message), kind (or type), source, permitted (or permission, consent),
 * name (or author). Other columns are ignored.
 */
export function parseRequestCsv(csv: string, defaults: z.input<typeof defaultsSchema> = {}): RequestItemInput[] {
  const d = defaultsSchema.parse(defaults);
  const rows = parseCsv(csv.replace(/^﻿/, ''));
  if (rows.length === 0) return [];
  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const textCol = col('text', 'comment', 'question', 'response', 'message', 'request', 'body');
  if (textCol < 0) throw new ValidationError('The CSV needs a header row with a "text" column.');
  const kindCol = col('kind', 'type');
  const sourceCol = col('source', 'channel', 'where');
  const permittedCol = col('permitted', 'permission', 'consent', 'allowed');
  const nameCol = col('name', 'author', 'customer', 'from');

  const items: RequestItemInput[] = [];
  for (const row of rows.slice(1)) {
    const text = row[textCol]?.trim() ?? '';
    if (!text) continue;
    const rawKind = kindCol >= 0 ? row[kindCol]?.trim().toLowerCase() : '';
    const kind = (REQUEST_KINDS as readonly string[]).includes(rawKind ?? '')
      ? (rawKind as RequestKind)
      : rawKind === 'support question' || rawKind === 'ticket'
        ? 'support'
        : rawKind === 'survey response'
          ? 'survey'
          : d.kind;
    const rawPermitted = permittedCol >= 0 ? row[permittedCol]?.trim().toLowerCase() ?? '' : '';
    const permitted = TRUE_WORDS.has(rawPermitted) ? true : FALSE_WORDS.has(rawPermitted) ? false : d.permitted;
    items.push({
      text: text.slice(0, MAX_REQUEST_CHARS),
      kind,
      sourceLabel: sourceCol >= 0 ? (row[sourceCol]?.trim() || d.sourceLabel) : d.sourceLabel,
      permitted,
      ...(nameCol >= 0 && row[nameCol]?.trim() ? { name: row[nameCol]!.trim() } : {}),
    });
  }
  return items;
}

/**
 * Import requests: redact, store, and (by default) group the new ones into themes. Retrying the
 * same import adds nothing: an identical redacted request from the same source is found, not
 * inserted again. Editors may import; keeping the original text is the owner's call.
 */
export async function importRequests(ctx: Ctx, input: ImportRequestsInput): Promise<ImportRequestsResult> {
  requireRole(ctx, 'editor');
  const parsed = importSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the requests and try again.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  const data = parsed.data;
  if (data.keepOriginals) requireRole(ctx, 'owner');

  const items: z.output<typeof itemSchema>[] = [...data.items];
  if (data.pasted) {
    for (const text of splitPasted(data.pasted)) {
      items.push(itemSchema.parse({ text: text.slice(0, MAX_REQUEST_CHARS), kind: data.defaults.kind, sourceLabel: data.defaults.sourceLabel, permitted: data.defaults.permitted }));
    }
  }
  if (data.csv) {
    for (const item of parseRequestCsv(data.csv, data.defaults)) items.push(itemSchema.parse(item));
  }
  if (items.length === 0) throw new ValidationError('Paste at least one request or choose a CSV file.');
  if (items.length > MAX_REQUESTS_PER_IMPORT) throw new ValidationError(`Import at most ${MAX_REQUESTS_PER_IMPORT} requests at a time.`);

  const removed: Record<RedactionKind, number> = { email: 0, phone: 0, link: 0, handle: 0, address: 0, name: 0 };
  const prepared = items.map((item) => {
    const knownNames = item.name ? [item.name] : [];
    const text = redactText(item.text, { knownNames });
    const label = redactText(item.sourceLabel, { knownNames });
    for (const key of Object.keys(removed) as RedactionKind[]) removed[key] += text.removed[key] + label.removed[key];
    return {
      kind: item.kind,
      permitted: item.permitted,
      sourceLabel: label.text.slice(0, 120),
      // Without permission the text is not kept; a short fingerprint still makes a retry idempotent.
      text: item.permitted ? text.text : `${NOT_PERMITTED_TEXT} (ref ${sha256Hex(text.text).slice(0, 10)})`,
      original: item.text,
    };
  });

  const outcome = await ctx.db(async (tx) => {
    // One import at a time per workspace, so the duplicate check below cannot race.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`creation:requests:${ctx.workspaceId}`}, 0))`);
    let duplicates = 0;
    const inserted: { id: string; original: string }[] = [];
    for (const item of prepared) {
      {
        const [existing] = await tx
          .select({ id: requestEvidence.id })
          .from(requestEvidence)
          .where(
            and(
              eq(requestEvidence.workspaceId, ctx.workspaceId),
              eq(requestEvidence.kind, item.kind),
              eq(requestEvidence.sourceLabel, item.sourceLabel),
              eq(requestEvidence.text, item.text),
            ),
          )
          .limit(1);
        if (existing) {
          duplicates++;
          continue;
        }
      }
      const id = newId('requestEvidence');
      await tx.insert(requestEvidence).values({
        id,
        workspaceId: ctx.workspaceId,
        themeId: null,
        kind: item.kind,
        text: item.text,
        sourceLabel: item.sourceLabel,
        permitted: item.permitted,
        createdAt: ctx.now(),
      });
      inserted.push({ id, original: item.original });
    }
    const notPermitted = prepared.filter((p) => !p.permitted).length;
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'requests.imported',
      subjectType: 'request_evidence',
      summary: `Imported ${inserted.length} request${inserted.length === 1 ? '' : 's'} with names and contact details removed${
        duplicates ? ` (${duplicates} already imported)` : ''
      }${notPermitted ? `; ${notPermitted} without permission are kept out of the analysis` : ''}.`,
      detail: { imported: inserted.length, duplicates, notPermitted, removed, keptOriginals: data.keepOriginals },
    });
    return { inserted, duplicates, notPermitted };
  });

  let originalsAssetId: string | null = null;
  if (data.keepOriginals && outcome.inserted.length > 0) {
    const asset = await createAsset(ctx, {
      kind: 'source_file',
      label: `Original requests (${outcome.inserted.length}), kept by owner choice`,
      bytes: Buffer.from(JSON.stringify({ requests: outcome.inserted.map((r) => ({ requestEvidenceId: r.id, text: r.original })) }, null, 2), 'utf8'),
      mime: 'application/json',
      meta: { purpose: 'creation.original_requests', requestEvidenceIds: outcome.inserted.map((r) => r.id) },
    });
    originalsAssetId = asset.id;
  }

  const grouping = data.group && outcome.inserted.length > 0 ? await groupRequests(ctx) : null;
  return {
    imported: outcome.inserted.length,
    duplicates: outcome.duplicates,
    notPermitted: outcome.notPermitted,
    removed,
    originalsAssetId,
    grouping,
  };
}

/** Permitted requests not yet in a theme, oldest first. */
export async function listUngroupedRequests(ctx: Ctx): Promise<RequestEvidence[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(requestEvidence)
      .where(and(eq(requestEvidence.workspaceId, ctx.workspaceId), eq(requestEvidence.permitted, true), isNull(requestEvidence.themeId)))
      .orderBy(asc(requestEvidence.createdAt), asc(requestEvidence.id)),
  );
}
