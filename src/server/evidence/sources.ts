/**
 * Sources (REQUIREMENTS E1, E6, F1, R5): PDF, DOCX, pasted text and public pages become dated,
 * hashed `source_versions` with located `source_segments`.
 *
 * - Uploads pass `assertUploadAllowed` (size cap, magic bytes, extension) and are stored as a
 *   private `source_file` asset. They are never public.
 * - Files are parsed in the `source.import` job, never in the request and never inside a
 *   transaction. Pasted text and fetched pages are small and parsed in the request.
 * - Pages that look scanned are flagged for text recognition or manual review; their text is
 *   never guessed.
 * - Text that looks addressed to an AI is recorded as an injection flag and shown to the owner.
 *   It changes nothing: it is data like the rest of the file.
 * - Importing identical content again is a no-op (same content hash).
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '@/db/client';
import { products, sources, sourceSegments, sourceVersions, assets } from '@/db/schema';
import type { DetectedPrice, InjectionFlag } from '@/db/types';
import { sha256Hex } from '@/lib/crypto';
import { BlockedError, NotFoundError, ValidationError, errorMessage, isAppError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import {
  actorLabel,
  deleteAsset,
  createAsset,
  enqueueJob,
  logActivity,
  readAsset,
  requireRole,
  upsertAttention,
  type Ctx,
} from '@/server/core';
import { scanForInstructions } from '@/server/providers/llm';
import {
  assertUploadAllowed,
  detectPrices,
  docxSegments,
  extractDocx,
  extractHtml,
  extractPdf,
  htmlSegments,
  normalizeText,
  pdfSegments,
  textSegments,
  validateUrl,
  type LocatedSegment,
} from '@/server/media';
import { comparePrices } from './conflicts';
import { pageFetcher } from './fetcher';
import { setProductHealth } from './products';
import { MAX_SOURCE_FILE_BYTES, scannedNote, type Source, type SourceRole, type SourceSegment, type SourceVersion } from './types';

export const PENDING_NOTE = 'Waiting to be read.';

export interface ImportResult {
  source: Source;
  version: SourceVersion;
  /** False when identical content was already imported for this product (nothing changed). */
  created: boolean;
  /** The `source.import` job that reads a file, when one was queued. */
  jobId: string | null;
}

/** What a parser produced, ready to store. */
export interface ParsedSource {
  segments: LocatedSegment[];
  pageCount: number | null;
  title: string | null;
  scannedPages: number[];
  detectedPrices: DetectedPrice[];
}

const roleSchema = z.enum(['file', 'checkout', 'page', 'supporting']);

function productLock(productId: string): string {
  return `evidence:product:${productId}`;
}

/**
 * Serialise evidence writes for one product (imports, price comparisons) until the caller's
 * transaction ends. Call inside ctx.db.
 */
export async function lockProduct(tx: Tx, productId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${productLock(productId)}, 0))`);
}

/* ───────────── reads ───────────── */

export async function listSources(ctx: Ctx, productId: string): Promise<Source[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, productId)))
      .orderBy(asc(sources.createdAt), asc(sources.id)),
  );
}

export async function getSource(ctx: Ctx, sourceId: string): Promise<Source | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.id, sourceId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

export async function listSourceVersions(ctx: Ctx, sourceId: string): Promise<SourceVersion[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(sourceVersions)
      .where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), eq(sourceVersions.sourceId, sourceId)))
      .orderBy(desc(sourceVersions.versionNo)),
  );
}

export async function getSourceVersion(ctx: Ctx, versionId: string): Promise<SourceVersion | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(sourceVersions)
      .where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), eq(sourceVersions.id, versionId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

export async function listSegments(ctx: Ctx, versionId: string): Promise<SourceSegment[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(sourceSegments)
      .where(and(eq(sourceSegments.workspaceId, ctx.workspaceId), eq(sourceSegments.sourceVersionId, versionId)))
      .orderBy(asc(sourceSegments.ordinal)),
  );
}

/* ───────────── version bookkeeping ───────────── */

interface NewVersion {
  productId: string;
  kind: Source['kind'];
  role: SourceRole;
  label: string;
  url?: string | null;
  contentHash: string;
  byteSize: number;
  mime: string | null;
  storageKey?: string | null;
  pending: boolean;
}

/**
 * Insert-or-find a source version for this content. Runs under a per-product lock, so two
 * imports of the same bytes at once produce one version. A new version of an existing source
 * (same URL, or same file name and kind) gets the next number.
 */
async function findOrCreateVersion(ctx: Ctx, input: NewVersion): Promise<{ source: Source; version: SourceVersion; created: boolean }> {
  return ctx.db(async (tx) => {
    await lockProduct(tx, input.productId);
    const [product] = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, input.productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!product) throw new NotFoundError('Product');

    // Only content that is current right now is a no-op. Content that matches an older version
    // (a checkout back at an earlier price, file A → B → A) becomes a new current version, so
    // everything that reads the current version (price comparison, change watch) sees it.
    const sameContent = await tx
      .select({ version: sourceVersions, source: sources })
      .from(sourceVersions)
      .innerJoin(sources, eq(sources.id, sourceVersions.sourceId))
      .where(
        and(
          eq(sources.workspaceId, ctx.workspaceId),
          eq(sources.productId, input.productId),
          eq(sources.role, input.role),
          eq(sourceVersions.contentHash, input.contentHash),
          input.url ? eq(sources.url, input.url) : sql`true`,
        ),
      )
      .orderBy(desc(sourceVersions.versionNo));
    const hit = sameContent.find((r) => r.source.currentVersionId === r.version.id);
    if (hit) return { source: hit.source, version: hit.version, created: false };
    const earlier = sameContent[0]?.version ?? null;

    const match = await tx
      .select()
      .from(sources)
      .where(
        and(
          eq(sources.workspaceId, ctx.workspaceId),
          eq(sources.productId, input.productId),
          eq(sources.kind, input.kind),
          eq(sources.role, input.role),
          input.url ? eq(sources.url, input.url) : eq(sources.label, input.label),
        ),
      )
      .orderBy(asc(sources.createdAt))
      .limit(1);
    let source = match[0];
    if (!source) {
      [source] = await tx
        .insert(sources)
        .values({
          id: newId('source'),
          workspaceId: ctx.workspaceId,
          productId: input.productId,
          kind: input.kind,
          role: input.role,
          label: input.label,
          url: input.url ?? null,
          status: input.pending ? 'needs_review' : 'current',
          createdBy: actorLabel(ctx),
          createdAt: ctx.now(),
        })
        .returning();
    }
    const [{ next }] = (await tx
      .select({ next: sql<number>`coalesce(max(${sourceVersions.versionNo}), 0)::int + 1` })
      .from(sourceVersions)
      .where(eq(sourceVersions.sourceId, source!.id))) as [{ next: number }];

    const [version] = await tx
      .insert(sourceVersions)
      .values({
        id: newId('sourceVersion'),
        workspaceId: ctx.workspaceId,
        sourceId: source!.id,
        versionNo: Number(next),
        contentHash: input.contentHash,
        storageKey: input.storageKey ?? null,
        mime: input.mime,
        byteSize: input.byteSize,
        extractionStatus: input.pending ? 'needs_review' : 'ok',
        extractionNote: input.pending ? PENDING_NOTE : null,
        fetchedAt: ctx.now(),
        createdAt: ctx.now(),
      })
      .returning();
    const [updated] = await tx
      .update(sources)
      .set({ currentVersionId: version!.id, ...(input.pending ? { status: 'needs_review' as const } : {}), lastCheckedAt: ctx.now(), lastError: null })
      .where(and(eq(sources.id, source!.id), eq(sources.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'source.version_created',
      subjectType: 'source_version',
      subjectId: version!.id,
      productId: input.productId,
      summary: `Saved version ${version!.versionNo} of "${input.label}".${earlier ? ` Same content as version ${earlier.versionNo}, which is current again.` : ''}`,
      detail: { sourceId: source!.id, contentHash: input.contentHash, kind: input.kind, role: input.role, ...(earlier ? { sameContentAs: earlier.id } : {}) },
    });
    return { source: updated!, version: version!, created: true };
  });
}

/** Injection flags for located segments (REQUIREMENTS F1): recorded, shown, never obeyed. */
export function injectionFlagsOf(segments: readonly LocatedSegment[]): InjectionFlag[] {
  const flags: InjectionFlag[] = [];
  for (const segment of segments) {
    const scan = scanForInstructions(segment.text);
    for (const match of scan.matches) {
      flags.push({ locator: segment.locator, excerpt: match.excerpt, pattern: match.pattern });
      if (flags.length >= 50) return flags;
    }
  }
  return flags;
}

/**
 * Store what a parser produced on a version, and everything that follows from it: injection
 * and scan notices for the owner, the product's refresh time, the offer extraction or the
 * price comparison. Re-entrant: joins the caller's transaction.
 */
export async function storeParsed(ctx: Ctx, versionId: string, parsed: ParsedSource): Promise<SourceVersion> {
  const flags = injectionFlagsOf(parsed.segments);
  return ctx.db(async (tx) => {
    const [row] = await tx
      .select({ version: sourceVersions, source: sources })
      .from(sourceVersions)
      .innerJoin(sources, eq(sources.id, sourceVersions.sourceId))
      .where(and(eq(sourceVersions.id, versionId), eq(sourceVersions.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!row) throw new NotFoundError('Source version');
    const { source } = row;

    await tx.delete(sourceSegments).where(and(eq(sourceSegments.sourceVersionId, versionId), eq(sourceSegments.workspaceId, ctx.workspaceId)));
    if (parsed.segments.length > 0) {
      await tx.insert(sourceSegments).values(
        parsed.segments.map((segment, i) => ({
          id: newId('sourceSegment'),
          workspaceId: ctx.workspaceId,
          sourceVersionId: versionId,
          ordinal: i + 1,
          locator: segment.locator,
          text: segment.text,
        })),
      );
    }

    const total = parsed.pageCount ?? 0;
    const allScanned = parsed.scannedPages.length > 0 && parsed.segments.length === 0;
    const extractionStatus: SourceVersion['extractionStatus'] = allScanned
      ? 'unreadable_scan'
      : parsed.scannedPages.length > 0
        ? 'needs_review'
        : parsed.segments.length === 0
          ? 'needs_review'
          : 'ok';
    const note =
      scannedNote(parsed.scannedPages, total) ?? (parsed.segments.length === 0 ? 'No readable text was found in this source.' : null);

    const [version] = await tx
      .update(sourceVersions)
      .set({
        pageCount: parsed.pageCount,
        title: parsed.title?.slice(0, 300) ?? null,
        extractionStatus,
        extractionNote: note,
        detectedPrices: parsed.detectedPrices,
        injectionFlags: flags,
      })
      .where(and(eq(sourceVersions.id, versionId), eq(sourceVersions.workspaceId, ctx.workspaceId)))
      .returning();

    await tx
      .update(sources)
      .set({ status: extractionStatus === 'ok' && flags.length === 0 ? 'current' : 'needs_review', lastCheckedAt: ctx.now(), lastError: null })
      .where(and(eq(sources.id, source.id), eq(sources.workspaceId, ctx.workspaceId)));
    await setProductHealth(ctx, source.productId, 'current', { refreshedOk: true });

    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'source.read',
      subjectType: 'source_version',
      subjectId: versionId,
      productId: source.productId,
      summary: `Read "${source.label}": ${parsed.segments.length} located passages${parsed.pageCount ? ` from ${parsed.pageCount} pages` : ''}.`,
      detail: {
        segments: parsed.segments.length,
        pageCount: parsed.pageCount,
        scannedPages: parsed.scannedPages,
        injectionFlags: flags.length,
        prices: parsed.detectedPrices.map((p) => `${p.amountMinor} ${p.currency}`),
      },
    });

    const href = `/app/products/${source.productId}?tab=sources`;
    if (flags.length > 0) {
      const pages = [...new Set(flags.map((f) => f.locator.page).filter((p): p is number => p !== undefined))];
      const where = pages.length ? `${pages.length === 1 ? 'Page' : 'Pages'} ${pages.join(', ')} of "${source.label}"` : `"${source.label}"`;
      await logActivity(ctx, {
        workflow: 'security',
        action: 'source.injection_flagged',
        subjectType: 'source_version',
        subjectId: versionId,
        productId: source.productId,
        summary: `${where} contains text written to instruct an AI. It was stored as evidence and ignored.`,
        detail: { patterns: [...new Set(flags.map((f) => f.pattern))], count: flags.length },
      });
      await upsertAttention(ctx, {
        kind: 'review',
        code: 'source_injection',
        title: 'Source contains instructions for an AI',
        body: `${where} contains text that tries to give an AI instructions. The studio treated it as data and ignored it: nothing was sent, published or changed. Check the source if you did not expect this.`,
        actionLabel: 'Review source',
        actionHref: href,
        dedupeKey: `source_injection:${versionId}`,
        subjectType: 'source_version',
        subjectId: versionId,
        productId: source.productId,
      });
    }
    if (parsed.scannedPages.length > 0) {
      await upsertAttention(ctx, {
        kind: 'review',
        code: 'source_scanned',
        title: allScanned ? 'Scanned file needs text recognition' : 'Scanned pages need review',
        body: `${parsed.scannedPages.length === 1 ? 'Page' : 'Pages'} ${parsed.scannedPages.join(', ')} of "${source.label}" ${
          parsed.scannedPages.length === 1 ? 'is an image without text' : 'are images without text'
        }. The studio did not guess ${parsed.scannedPages.length === 1 ? 'its' : 'their'} content. Upload a version with text, paste the text, or review it by hand.`,
        actionLabel: 'Review source',
        actionHref: href,
        dedupeKey: `source_scanned:${versionId}`,
        subjectType: 'source_version',
        subjectId: versionId,
        productId: source.productId,
      });
    }

    await afterVersionReady(ctx, source, version!);
    return version!;
  });
}

/**
 * What a new readable version sets in motion. A product file or page queues an offer
 * extraction; a checkout source is compared with the offer's price (REQUIREMENTS E3).
 */
async function afterVersionReady(ctx: Ctx, source: Source, version: SourceVersion): Promise<void> {
  if (source.role === 'checkout') {
    await comparePrices(ctx, source.productId);
    return;
  }
  if ((source.role === 'file' || source.role === 'page') && version.extractionStatus !== 'unreadable_scan') {
    await enqueueOfferExtraction(ctx, source.productId, version.id);
  }
}

/** Queue one offer extraction per new source version (idempotent on the version). */
export async function enqueueOfferExtraction(ctx: Ctx, productId: string, triggerId: string): Promise<string> {
  const { job } = await enqueueJob(ctx, {
    type: 'offer.extract',
    taskKey: `offer.extract:${productId}:${triggerId}`,
    payload: { productId, triggerId },
    subject: { type: 'product', id: productId },
  });
  return job.id;
}

/* ───────────── file import ───────────── */

const fileInputSchema = z.object({
  filename: z.string().trim().min(1, 'The file needs a name.').max(200, 'The file name is too long.'),
  role: roleSchema.default('file'),
});

/**
 * Store an uploaded PDF, DOCX or text file as a private source version and queue
 * `source.import` to read it. Identical bytes imported again return the existing version.
 */
export async function importFileSource(
  ctx: Ctx,
  productId: string,
  input: { filename: string; bytes: Uint8Array; role?: SourceRole },
): Promise<ImportResult> {
  requireRole(ctx, 'editor');
  const { filename, role } = fileInputSchema.parse({ filename: input.filename, role: input.role });
  const sniffed = assertUploadAllowed(input.bytes, filename, { allow: ['pdf', 'docx', 'text'], maxBytes: MAX_SOURCE_FILE_BYTES });
  const kind: Source['kind'] = sniffed.kind === 'pdf' ? 'pdf' : sniffed.kind === 'docx' ? 'docx' : 'text';
  const hash = sha256Hex(input.bytes);
  const label = filename.replace(/^.*[\\/]/, '');

  // Cheap pre-check so a repeated upload does not store the bytes again.
  const existing = await findVersionByHash(ctx, productId, hash, role);
  if (existing) return { ...existing, created: false, jobId: null };

  const asset = await createAsset(ctx, {
    kind: 'source_file',
    label,
    bytes: input.bytes,
    mime: sniffed.mime,
    productId,
    publicOk: false,
    meta: { role },
  });
  try {
    return await ctx.db(async (tx) => {
      const found = await findOrCreateVersion(ctx, {
        productId,
        kind,
        role,
        label,
        contentHash: hash,
        byteSize: input.bytes.length,
        mime: sniffed.mime,
        storageKey: asset.storageKey,
        pending: true,
      });
      if (!found.created) throw new DuplicateImport(found);
      await tx
        .update(assets)
        .set({ sourceVersionId: found.version.id })
        .where(and(eq(assets.id, asset.id), eq(assets.workspaceId, ctx.workspaceId)));
      const { job } = await enqueueJob(ctx, {
        type: 'source.import',
        taskKey: `source.import:${found.version.id}`,
        payload: { sourceVersionId: found.version.id, assetId: asset.id },
        subject: { type: 'source_version', id: found.version.id },
      });
      return { ...found, jobId: job.id };
    });
  } catch (error) {
    if (error instanceof DuplicateImport) {
      await deleteAsset(ctx, asset.id).catch(() => undefined);
      return { source: error.found.source, version: error.found.version, created: false, jobId: null };
    }
    await deleteAsset(ctx, asset.id).catch(() => undefined);
    throw error;
  }
}

class DuplicateImport extends Error {
  constructor(readonly found: { source: Source; version: SourceVersion }) {
    super('duplicate import');
  }
}

async function findVersionByHash(ctx: Ctx, productId: string, hash: string, role: SourceRole): Promise<{ source: Source; version: SourceVersion } | null> {
  const rows = await ctx.db((tx) =>
    tx
      .select({ version: sourceVersions, source: sources })
      .from(sourceVersions)
      .innerJoin(sources, eq(sources.id, sourceVersions.sourceId))
      .where(
        and(
          eq(sources.workspaceId, ctx.workspaceId),
          eq(sources.productId, productId),
          eq(sources.role, role),
          eq(sourceVersions.contentHash, hash),
          // Only the current version makes a re-upload a no-op (see findOrCreateVersion).
          eq(sources.currentVersionId, sourceVersions.id),
        ),
      )
      .limit(1),
  );
  return rows[0] ?? null;
}

/**
 * The `source.import` job body: read the stored file outside any transaction, then store
 * the located segments in one. Safe to run twice.
 */
export async function runSourceImport(ctx: Ctx, payload: { sourceVersionId: string; assetId: string }, signal?: AbortSignal): Promise<{ segments: number; status: string }> {
  const row = await ctx.db(async (tx) => {
    const [found] = await tx
      .select({ version: sourceVersions, source: sources })
      .from(sourceVersions)
      .innerJoin(sources, eq(sources.id, sourceVersions.sourceId))
      .where(and(eq(sourceVersions.id, payload.sourceVersionId), eq(sourceVersions.workspaceId, ctx.workspaceId)))
      .limit(1);
    return found ?? null;
  });
  if (!row) throw new NotFoundError('Source version');
  if (row.version.extractionNote !== PENDING_NOTE) {
    return { segments: -1, status: row.version.extractionStatus };
  }

  const { bytes } = await readAsset(ctx, payload.assetId, { purpose: 'source_import' });
  let parsed: ParsedSource;
  try {
    parsed = await parseFile(row.source.kind, bytes, ctx.workspace.settings.currency, signal);
  } catch (error) {
    const message = isAppError(error) ? error.message : 'The file could not be read.';
    await ctx.db(async (tx) => {
      await tx
        .update(sourceVersions)
        .set({ extractionStatus: 'failed', extractionNote: message })
        .where(and(eq(sourceVersions.id, row.version.id), eq(sourceVersions.workspaceId, ctx.workspaceId)));
      await tx
        .update(sources)
        .set({ status: 'failed', lastError: message, lastCheckedAt: ctx.now() })
        .where(and(eq(sources.id, row.source.id), eq(sources.workspaceId, ctx.workspaceId)));
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'source.read_failed',
        subjectType: 'source_version',
        subjectId: row.version.id,
        productId: row.source.productId,
        summary: `Could not read "${row.source.label}": ${message}`,
        detail: { code: isAppError(error) ? error.code : 'error', error: errorMessage(error).slice(0, 300) },
      });
    });
    throw error;
  }
  const version = await storeParsed(ctx, row.version.id, parsed);
  return { segments: parsed.segments.length, status: version.extractionStatus };
}

/** Parse file bytes by kind. Pure: no database. */
export async function parseFile(kind: Source['kind'], bytes: Uint8Array, currency: string, signal?: AbortSignal): Promise<ParsedSource> {
  const dollarCurrency = ['USD', 'CAD', 'AUD', 'NZD'].includes(currency) ? currency : 'USD';
  if (kind === 'pdf') {
    const doc = await extractPdf(bytes, { signal });
    const segments = pdfSegments(doc);
    return {
      segments,
      pageCount: doc.pageCount,
      title: doc.meta.title ?? null,
      scannedPages: doc.pages.filter((p) => p.looksScanned).map((p) => p.pageNo),
      detectedPrices: detectPrices(segments, { dollarCurrency }),
    };
  }
  if (kind === 'docx') {
    const doc = await extractDocx(bytes, { signal });
    const segments = docxSegments(doc);
    return { segments, pageCount: null, title: null, scannedPages: [], detectedPrices: detectPrices(segments, { dollarCurrency }) };
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const segments = textSegments(text);
  return { segments, pageCount: null, title: null, scannedPages: [], detectedPrices: detectPrices(segments, { dollarCurrency }) };
}

/* ───────────── pasted text ───────────── */

const textInputSchema = z.object({
  label: z.string().trim().min(1, 'Give the text a short name.').max(200),
  text: z.string().min(1, 'Paste some text.').max(400_000, 'The text is too long; the limit is 400,000 characters.'),
  role: roleSchema.default('file'),
});

/** Pasted text becomes a source version right away (it is small and needs no parser). */
export async function importTextSource(
  ctx: Ctx,
  productId: string,
  input: { label: string; text: string; role?: SourceRole },
): Promise<ImportResult> {
  requireRole(ctx, 'editor');
  const data = textInputSchema.parse(input);
  const normalized = normalizeText(data.text);
  if (!normalized) throw new ValidationError('Paste some text.');
  const segments = textSegments(normalized);
  const hash = sha256Hex(normalized);
  const parsed: ParsedSource = {
    segments,
    pageCount: null,
    title: null,
    scannedPages: [],
    detectedPrices: detectPrices(segments, { confidence: data.role === 'checkout' ? 'high' : 'medium' }),
  };
  return ctx.db(async () => {
    const found = await findOrCreateVersion(ctx, {
      productId,
      kind: 'text',
      role: data.role,
      label: data.label,
      contentHash: hash,
      byteSize: Buffer.byteLength(normalized),
      mime: 'text/plain',
      pending: false,
    });
    if (!found.created) return { ...found, jobId: null };
    const version = await storeParsed(ctx, found.version.id, parsed);
    const [source] = await ctx.db((tx) => tx.select().from(sources).where(eq(sources.id, found.source.id)).limit(1));
    return { source: source!, version, created: true, jobId: null };
  });
}

/* ───────────── web pages ───────────── */

export interface FetchedPage {
  url: string;
  finalUrl: string;
  parsed: ParsedSource;
  contentHash: string;
  byteSize: number;
}

/**
 * Fetch and parse one public page. Network and parsing only: call it outside any
 * transaction. Respects the workspace's approved import hosts.
 */
export async function fetchPage(ctx: Ctx, url: string, signal?: AbortSignal): Promise<FetchedPage> {
  const allowHosts = ctx.workspace.settings.allowedImportHosts;
  const result = await pageFetcher()(url, { allowHosts });
  if (signal?.aborted) throw new BlockedError('cancelled', 'The page import was cancelled.');
  const extraction = await extractHtml(result.text, result.finalUrl, { signal });
  const segments = htmlSegments(extraction);
  const fromText = detectPrices(segments, { confidence: 'medium' });
  const seen = new Set<string>();
  const detectedPrices: DetectedPrice[] = [];
  for (const price of [...extraction.prices, ...fromText]) {
    const key = `${price.amountMinor} ${price.currency}`;
    if (seen.has(key)) continue;
    seen.add(key);
    detectedPrices.push(price);
  }
  return {
    url,
    finalUrl: result.finalUrl,
    parsed: { segments, pageCount: null, title: extraction.title || null, scannedPages: [], detectedPrices },
    contentHash: contentHash(segments.map((s) => [s.locator.selector ?? s.locator.section ?? '', s.text])),
    byteSize: result.bytes,
  };
}

const urlInputSchema = z.object({
  url: z.string().trim().min(1, 'Paste the page address.').max(2000, 'That address is too long.'),
  role: roleSchema.default('page'),
  label: z.string().trim().max(200).optional(),
});

/** Validate an owner-supplied address before any network call. Throws a ValidationError. */
export function assertImportableUrl(raw: string): string {
  try {
    return validateUrl(raw).toString();
  } catch (error) {
    throw new ValidationError(isAppError(error) ? error.message : 'That is not a valid web address.', { fieldErrors: { url: ['Check the address.'] } });
  }
}

/**
 * Import an authorized public page (product page or checkout). The page is fetched with the
 * SSRF-guarded fetcher in the request, outside any transaction; an identical page is a no-op.
 */
export async function importUrlSource(
  ctx: Ctx,
  productId: string,
  url: string,
  opts: { role?: SourceRole; label?: string; signal?: AbortSignal } = {},
): Promise<ImportResult> {
  requireRole(ctx, 'editor');
  const data = urlInputSchema.parse({ url, role: opts.role, label: opts.label });
  const target = assertImportableUrl(data.url);
  const product = await ctx.db((tx) =>
    tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  if (!product[0]) throw new NotFoundError('Product');

  const page = await fetchPage(ctx, target, opts.signal);
  return ctx.db(async () => {
    const found = await findOrCreateVersion(ctx, {
      productId,
      kind: 'url',
      role: data.role,
      label: data.label || page.parsed.title || new URL(target).host,
      url: target,
      contentHash: page.contentHash,
      byteSize: page.byteSize,
      mime: 'text/html',
      pending: false,
    });
    if (!found.created) {
      await ctx.db((tx) =>
        tx
          .update(sources)
          .set({ lastCheckedAt: ctx.now(), lastError: null })
          .where(and(eq(sources.id, found.source.id), eq(sources.workspaceId, ctx.workspaceId))),
      );
      return { ...found, jobId: null };
    }
    const version = await storeParsed(ctx, found.version.id, page.parsed);
    const [source] = await ctx.db((tx) => tx.select().from(sources).where(eq(sources.id, found.source.id)).limit(1));
    return { source: source!, version, created: true, jobId: null };
  });
}

/** Internal for change watch: add a version for refreshed content (same rules as an import). */
export async function addFetchedVersion(ctx: Ctx, source: Source, page: FetchedPage): Promise<{ version: SourceVersion; created: boolean }> {
  return ctx.db(async () => {
    const found = await findOrCreateVersion(ctx, {
      productId: source.productId,
      kind: source.kind,
      role: source.role,
      label: source.label,
      url: source.url,
      contentHash: page.contentHash,
      byteSize: page.byteSize,
      mime: 'text/html',
      pending: false,
    });
    if (!found.created) return { version: found.version, created: false };
    const version = await storeParsed(ctx, found.version.id, page.parsed);
    return { version, created: true };
  });
}

/** Segments of several versions at once, by version id. */
export async function segmentsByVersion(ctx: Ctx, versionIds: string[]): Promise<Map<string, SourceSegment[]>> {
  const out = new Map<string, SourceSegment[]>();
  if (versionIds.length === 0) return out;
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(sourceSegments)
      .where(and(eq(sourceSegments.workspaceId, ctx.workspaceId), inArray(sourceSegments.sourceVersionId, versionIds)))
      .orderBy(asc(sourceSegments.sourceVersionId), asc(sourceSegments.ordinal)),
  );
  for (const row of rows) {
    const list = out.get(row.sourceVersionId) ?? [];
    list.push(row);
    out.set(row.sourceVersionId, list);
  }
  return out;
}

/** Current version of every source of a product, with its source. */
export async function currentVersions(ctx: Ctx, productId: string, roles?: SourceRole[]): Promise<{ source: Source; version: SourceVersion }[]> {
  return ctx.db((tx) =>
    tx
      .select({ source: sources, version: sourceVersions })
      .from(sources)
      .innerJoin(sourceVersions, eq(sourceVersions.id, sources.currentVersionId))
      .where(
        and(
          eq(sources.workspaceId, ctx.workspaceId),
          eq(sources.productId, productId),
          ...(roles ? [inArray(sources.role, roles)] : []),
        ),
      )
      .orderBy(asc(sources.createdAt), asc(sources.id)),
  );
}
