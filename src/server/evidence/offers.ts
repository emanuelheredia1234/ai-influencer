/**
 * Offer versions (REQUIREMENTS E2, S2): built by the `offer.extract` job from the product's
 * sources, with evidence per field. The model proposes; code checks every locator against the
 * stored segments, prefers prices detected in the text, marks audience notes as hypotheses,
 * and stores a draft for the owner to approve.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { conflicts, offerVersions, products, rightsGrants, sources } from '@/db/schema';
import type { AllowedPreview, AudienceNote, FieldEvidence } from '@/db/types';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import { assertNotHeld, actorLabel, logActivity, releaseHolds, requireRole, type Ctx } from '@/server/core';
import { generateJson } from '@/server/providers/llm';
import { changedFields, notifyOfferSuperseded, propagateOfferChange, type OfferChange } from './changes';
import { proposeClaims } from './claims';
import { comparePrices } from './conflicts';
import {
  checkEvidenceList,
  OfferExtractionSchema,
  segmentContaining,
  toDocuments,
  type EvidenceSource,
  type OfferExtraction,
  type SegmentIndex,
} from './extraction';
import { currentVersions, enqueueOfferExtraction, segmentsByVersion } from './sources';
import { squash, type OfferField, type OfferVersion, type Product } from './types';

/* ───────────── reads ───────────── */

/** The offer version others build on: the latest approved, else the latest draft, else null. */
export async function getCurrentOfferVersion(ctx: Ctx, productId: string): Promise<OfferVersion | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(desc(offerVersions.versionNo)),
  );
  return rows.find((o) => o.status === 'approved') ?? rows[0] ?? null;
}

export async function getOfferVersion(ctx: Ctx, offerVersionId: string): Promise<OfferVersion | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.id, offerVersionId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

/** Every version of a product's offer, newest first. */
export async function listOfferVersions(ctx: Ctx, productId: string): Promise<OfferVersion[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId)))
      .orderBy(desc(offerVersions.versionNo)),
  );
}

/* ───────────── writing versions ───────────── */

export interface OfferFields {
  title: string;
  edition: string | null;
  summary: string;
  audience: AudienceNote[];
  task: string;
  contents: string[];
  priceMinor: number | null;
  currency: string;
  renewalTerms: string | null;
  objections: string[];
  brandVoice: string;
  checkoutUrl: string | null;
  allowedPreview: AllowedPreview;
  fieldEvidence: Record<string, FieldEvidence>;
}

function fieldsHash(f: OfferFields): string {
  return contentHash({ ...f, allowedPreview: { ...f.allowedPreview, pages: [...f.allowedPreview.pages].sort((a, b) => a - b) } });
}

function fieldsOf(o: OfferVersion): OfferFields {
  return {
    title: o.title,
    edition: o.edition,
    summary: o.summary,
    audience: o.audience,
    task: o.task,
    contents: o.contents,
    priceMinor: o.priceMinor,
    currency: o.currency,
    renewalTerms: o.renewalTerms,
    objections: o.objections,
    brandVoice: o.brandVoice,
    checkoutUrl: o.checkoutUrl,
    allowedPreview: o.allowedPreview,
    fieldEvidence: o.fieldEvidence,
  };
}

/** Pages covered by active sample-page grants of a product (the allowed preview). */
export async function grantedSamplePages(ctx: Ctx, productId: string): Promise<number[]> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(rightsGrants)
      .where(
        and(
          eq(rightsGrants.workspaceId, ctx.workspaceId),
          eq(rightsGrants.productId, productId),
          eq(rightsGrants.subjectType, 'sample_pages'),
          eq(rightsGrants.status, 'active'),
        ),
      ),
  );
  const now = ctx.now().getTime();
  const pages = new Set<number>();
  for (const row of rows) {
    if (row.expiresAt && row.expiresAt.getTime() <= now) continue;
    const list = Array.isArray(row.detail.pages) ? (row.detail.pages as unknown[]) : [];
    for (const p of list) if (typeof p === 'number' && Number.isInteger(p)) pages.add(p);
  }
  return [...pages].sort((a, b) => a - b);
}

/**
 * Store a new draft offer version. Older drafts are superseded (their holds released first,
 * so nothing restores them later). The approved version stays until the owner approves this
 * one. Returns the existing latest version when nothing differs from it.
 */
export async function createOfferDraft(
  ctx: Ctx,
  productId: string,
  fields: OfferFields,
  opts: { origin: OfferVersion['origin']; note: string },
): Promise<{ offer: OfferVersion; created: boolean }> {
  return ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`evidence:offer:${productId}`}, 0))`);
    const live = await tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(desc(offerVersions.versionNo));
    const latest = live[0];
    if (latest && fieldsHash(fieldsOf(latest)) === fieldsHash(fields)) return { offer: latest, created: false };

    const [{ next }] = (await tx
      .select({ next: sql<number>`coalesce(max(${offerVersions.versionNo}), 0)::int + 1` })
      .from(offerVersions)
      .where(eq(offerVersions.productId, productId))) as [{ next: number }];
    const openPrice = await tx
      .select({ id: conflicts.id })
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, productId), eq(conflicts.field, 'price'), eq(conflicts.status, 'open')))
      .limit(1);

    const [offer] = await tx
      .insert(offerVersions)
      .values({
        id: newId('offerVersion'),
        workspaceId: ctx.workspaceId,
        productId,
        versionNo: Number(next),
        status: 'draft',
        ...fields,
        priceCopySuppressed: openPrice.length > 0,
        origin: opts.origin,
        createdBy: actorLabel(ctx),
        createdAt: ctx.now(),
      })
      .returning();

    for (const old of live.filter((o) => o.status === 'draft' || o.status === 'in_review' || (o.status === 'on_hold' && !o.approvedAt))) {
      await retireOffer(ctx, old, `Replaced by offer version ${offer!.versionNo}.`);
    }
    await tx.update(products).set({ currentOfferVersionId: offer!.id, updatedAt: ctx.now() }).where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'offer.drafted',
      subjectType: 'offer_version',
      subjectId: offer!.id,
      productId,
      summary: `Drafted offer version ${offer!.versionNo}: ${opts.note}`,
      detail: { origin: opts.origin, fieldsWithEvidence: Object.keys(fields.fieldEvidence).sort(), priceMinor: fields.priceMinor, currency: fields.currency },
    });
    return { offer: offer!, created: true };
  });
}

/** Mark an offer version superseded, releasing any hold on it first. */
async function retireOffer(ctx: Ctx, offer: OfferVersion, note: string): Promise<void> {
  await ctx.db(async (tx) => {
    if (offer.status === 'on_hold') await releaseHolds(ctx, { subjectType: 'offer_version', subjectId: offer.id }, note, { workflow: 'product_research' });
    await tx
      .update(offerVersions)
      .set({ status: 'superseded' })
      .where(and(eq(offerVersions.id, offer.id), eq(offerVersions.workspaceId, ctx.workspaceId)));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'offer.superseded',
      subjectType: 'offer_version',
      subjectId: offer.id,
      productId: offer.productId,
      summary: `Offer version ${offer.versionNo} superseded. ${note}`,
    });
    await notifyOfferSuperseded(ctx, { productId: offer.productId, offerVersionId: offer.id, versionNo: offer.versionNo, note });
  });
}

/**
 * Replace the live offer with a corrected copy (price conflict resolution, owner edits). The
 * old version is superseded at once and dependents of the changed fields are held for
 * regeneration with their approvals expired.
 */
export async function reviseOffer(
  ctx: Ctx,
  base: OfferVersion,
  patch: Partial<OfferFields>,
  opts: { reason: string; detail?: Record<string, unknown>; priceCopySuppressed?: boolean },
): Promise<{ offer: OfferVersion; change: OfferChange }> {
  return ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`evidence:offer:${base.productId}`}, 0))`);
    const [{ next }] = (await tx
      .select({ next: sql<number>`coalesce(max(${offerVersions.versionNo}), 0)::int + 1` })
      .from(offerVersions)
      .where(eq(offerVersions.productId, base.productId))) as [{ next: number }];
    const fields = { ...fieldsOf(base), ...patch };
    const [offer] = await tx
      .insert(offerVersions)
      .values({
        id: newId('offerVersion'),
        workspaceId: ctx.workspaceId,
        productId: base.productId,
        versionNo: Number(next),
        status: 'draft',
        ...fields,
        priceCopySuppressed: opts.priceCopySuppressed ?? false,
        origin: 'owner',
        createdBy: actorLabel(ctx),
        createdAt: ctx.now(),
      })
      .returning();
    const live = await tx
      .select()
      .from(offerVersions)
      .where(
        and(
          eq(offerVersions.workspaceId, ctx.workspaceId),
          eq(offerVersions.productId, base.productId),
          sql`${offerVersions.status} <> 'superseded'`,
          sql`${offerVersions.id} <> ${offer!.id}`,
        ),
      );
    for (const old of live) await retireOffer(ctx, old, `Replaced by offer version ${offer!.versionNo}: ${opts.reason}`);
    await tx
      .update(products)
      .set({ currentOfferVersionId: offer!.id, updatedAt: ctx.now() })
      .where(and(eq(products.id, base.productId), eq(products.workspaceId, ctx.workspaceId)));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'offer.revised',
      subjectType: 'offer_version',
      subjectId: offer!.id,
      productId: base.productId,
      summary: `Created offer version ${offer!.versionNo}: ${opts.reason}`,
      detail: { fromOfferVersionId: base.id, ...(opts.detail ?? {}) },
    });
    // Every live version that dependents may point at hands its changes on.
    const dependents: OfferChange['dependents'] = [];
    for (const old of live) {
      const result = await propagateOfferChange(ctx, {
        productId: base.productId,
        from: old,
        to: offer!,
        fields: changedFields(old, offer!),
        reason: opts.reason,
        detail: opts.detail,
      });
      for (const d of result.dependents) {
        const same = dependents.find((x) => x.dependentType === d.dependentType && x.dependentId === d.dependentId);
        if (same) same.fields = [...new Set([...same.fields, ...d.fields])];
        else dependents.push(d);
      }
    }
    const change: OfferChange = {
      productId: base.productId,
      fromOfferVersionId: base.id,
      toOfferVersionId: offer!.id,
      fields: changedFields(base, offer!),
      reason: opts.reason,
      dependents,
    };
    return { offer: offer!, change };
  });
}

/**
 * The owner approves one offer version (REQUIREMENTS W2: offers and prices need the owner).
 * Refused while it is held or while its price copy is suppressed by an open conflict. The
 * previously approved version is superseded; dependents of fields that changed are held.
 */
export async function approveOfferVersion(ctx: Ctx, offerVersionId: string): Promise<OfferVersion> {
  requireRole(ctx, 'owner');
  const offer = await getOfferVersion(ctx, offerVersionId);
  if (!offer) throw new NotFoundError('Offer version');
  if (offer.status === 'approved') return offer;
  if (offer.status === 'superseded') throw new ValidationError('This offer version was replaced by a newer one. Review the current version.');
  await assertNotHeld(ctx, 'offer_version', offer.id);
  if (offer.priceCopySuppressed) {
    throw new BlockedError('price_suppressed', 'The file price and the checkout price differ. Resolve the price conflict before approving the offer.', {
      offerVersionId: offer.id,
    });
  }
  return ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`evidence:offer:${offer.productId}`}, 0))`);
    const previous = await tx
      .select()
      .from(offerVersions)
      .where(
        and(
          eq(offerVersions.workspaceId, ctx.workspaceId),
          eq(offerVersions.productId, offer.productId),
          inArray(offerVersions.status, ['approved', 'on_hold']),
          sql`${offerVersions.id} <> ${offer.id}`,
        ),
      );
    const [approved] = await tx
      .update(offerVersions)
      .set({ status: 'approved', approvedBy: actorLabel(ctx), approvedAt: ctx.now() })
      .where(and(eq(offerVersions.id, offer.id), eq(offerVersions.workspaceId, ctx.workspaceId), inArray(offerVersions.status, ['draft', 'in_review'])))
      .returning();
    if (!approved) throw new ValidationError('This offer version can no longer be approved. Reload and try again.');
    for (const old of previous.filter((o) => o.versionNo < offer.versionNo)) {
      await retireOffer(ctx, old, `Offer version ${offer.versionNo} was approved.`);
      const fields = changedFields(old, approved);
      if (fields.length > 0) {
        await propagateOfferChange(ctx, {
          productId: offer.productId,
          from: old,
          to: approved,
          fields,
          reason: `The offer changed (${fields.join(', ')}). Regenerate against version ${approved.versionNo}.`,
        });
      }
    }
    // The owner has now reviewed the evidence the offer rests on.
    await tx
      .update(sources)
      .set({ reviewedVersionId: sql`${sources.currentVersionId}` })
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, offer.productId)));
    await tx
      .update(products)
      .set({ status: sql`case when ${products.status} = 'draft' then 'active' else ${products.status} end`, currentOfferVersionId: approved.id, updatedAt: ctx.now() })
      .where(and(eq(products.id, offer.productId), eq(products.workspaceId, ctx.workspaceId)));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'offer.approved',
      subjectType: 'offer_version',
      subjectId: approved.id,
      productId: offer.productId,
      summary: `Approved offer version ${approved.versionNo}.`,
      detail: { priceMinor: approved.priceMinor, currency: approved.currency },
    });
    return approved;
  });
}

/* ───────────── extraction ───────────── */

const OFFER_SYSTEM = [
  'You extract a product offer from the seller\'s own documents for a small business owner.',
  'Return only facts the documents state, each with the source version id, the exact locator printed',
  'before the passage (the JSON after "@@loc") and a short excerpt copied word for word from that passage.',
  'Audience notes are hypotheses unless a document states who the product is for.',
  'Prices are integers in minor units (12.00 USD = 1200) with an ISO currency code.',
  'Never include personal data about customers or anyone else.',
].join(' ');

const OFFER_INSTRUCTION =
  'Fill every field of the schema from the documents. Use null or an empty list when a document does not state it. ' +
  'For each field list the evidence passages it came from.';

export interface ExtractionResult {
  offer: OfferVersion | null;
  created: boolean;
  claimsCreated: number;
  skipped?: string;
}

/** Load a product's current sources with their segments, ready for the model. */
export async function loadEvidence(ctx: Ctx, productId: string): Promise<{ items: (EvidenceSource & { role: string })[]; index: SegmentIndex }> {
  const current = await currentVersions(ctx, productId);
  const usable = current.filter((c) => c.version.extractionStatus !== 'failed');
  const segs = await segmentsByVersion(
    ctx,
    usable.map((c) => c.version.id),
  );
  const index: SegmentIndex = new Map();
  const items = usable.map((c) => {
    const segments = segs.get(c.version.id) ?? [];
    index.set(c.version.id, segments);
    return { source: c.source, version: c.version, segments, role: c.source.role };
  });
  return { items, index };
}

/** Turn a checked model answer plus deterministic price detection into offer fields. */
export function buildOfferFields(
  product: Pick<Product, 'name'>,
  answer: OfferExtraction,
  index: SegmentIndex,
  items: (EvidenceSource & { role: string; version: EvidenceSource['version'] & { detectedPrices?: { amountMinor: number; currency: string; locator: FieldEvidence['locator']; excerpt: string }[] } })[],
  opts: { grantedPages: number[]; defaultCurrency: string },
): OfferFields {
  const evidence: Record<string, FieldEvidence> = {};
  const keep = <T>(field: OfferField, value: T, cited: OfferExtraction[keyof OfferExtraction], required: boolean): T | null => {
    const list = typeof cited === 'object' && cited !== null && 'evidence' in cited ? cited.evidence : [];
    const valid = checkEvidenceList(list, index);
    if (valid[0]) evidence[field] = valid[0];
    if (valid.length > 0) return value;
    if (list.length > 0) return null; // cited, but nothing checks out: drop it
    return required ? null : value;
  };

  const title = keep('title', answer.title.value, answer.title, true);
  const edition = keep('edition', answer.edition.value, answer.edition, true);
  const task = keep('task', answer.task.value, answer.task, true);
  const contents = keep('contents', answer.contents.value, answer.contents, true) ?? [];
  const renewalTerms = keep('renewalTerms', answer.renewalTerms.value, answer.renewalTerms, true);
  const objections = keep('objections', answer.objections.value, answer.objections, false) ?? [];
  const brandVoice = keep('brandVoice', answer.brandVoice.value, answer.brandVoice, false);
  const modelCheckout = keep('checkoutUrl', answer.checkoutUrl.value, answer.checkoutUrl, true);
  const previewSuggestion = keep('allowedPreview', answer.allowedPreview.value, answer.allowedPreview, true);

  const audienceCited = checkEvidenceList(answer.audience.evidence, index);
  if (audienceCited[0]) evidence.audience = audienceCited[0];
  const audience: AudienceNote[] = answer.audience.value.map((note) => ({
    text: note.text,
    // Without a passage that says who it is for, every audience note is a hypothesis.
    isHypothesis: audienceCited.length === 0 ? true : note.isHypothesis,
  }));

  // Price: a price detected in the product's own text wins over the model's reading.
  let priceMinor: number | null = null;
  let currency = opts.defaultCurrency;
  const fileItems = items.filter((i) => i.role === 'file' || i.role === 'page');
  const detected = fileItems.flatMap((i) => (i.version.detectedPrices ?? []).map((p) => ({ ...p, versionId: i.version.id })));
  const first = detected[0];
  if (first) {
    const segment = segmentContaining(index, first.versionId, first.locator);
    priceMinor = first.amountMinor;
    currency = first.currency;
    const excerpt = first.excerpt.replace(/^…|…$/g, '').trim();
    evidence.price = {
      sourceVersionId: first.versionId,
      locator: first.locator,
      excerpt: segment && squash(segment.text).includes(squash(excerpt)) ? excerpt : (segment?.text.slice(0, 200) ?? excerpt),
    };
  } else if (answer.price.value) {
    const valid = checkEvidenceList(answer.price.evidence, index).filter((e) => {
      const seg = segmentContaining(index, e.sourceVersionId, e.locator);
      // The cited passage must actually show a number.
      return seg ? /\d/.test(seg.text) : false;
    });
    if (valid[0]) {
      priceMinor = answer.price.value.amountMinor;
      currency = answer.price.value.currency.toUpperCase();
      evidence.price = valid[0];
    }
  }

  // Checkout link: an imported checkout page is the evidence; else what the documents state.
  const checkoutItem = items.find((i) => i.role === 'checkout' && i.source.url);
  let checkoutUrl: string | null = modelCheckout;
  if (checkoutItem?.source.url) {
    checkoutUrl = checkoutItem.source.url;
    const seg = checkoutItem.segments[0];
    if (seg) evidence.checkoutUrl = { sourceVersionId: checkoutItem.version.id, locator: seg.locator, excerpt: seg.text.slice(0, 200) };
  } else if (checkoutUrl && !/^https?:\/\//i.test(checkoutUrl)) {
    checkoutUrl = null;
    delete evidence.checkoutUrl;
  }

  return {
    title: (title ?? product.name).slice(0, 200),
    edition: edition ?? null,
    summary: answer.summary.slice(0, 800),
    audience,
    task: task ?? '',
    contents,
    priceMinor,
    currency,
    renewalTerms: renewalTerms ?? null,
    objections,
    brandVoice: brandVoice ?? '',
    checkoutUrl,
    allowedPreview: {
      // Pages the owner granted are the allowed preview; the model's suggestion is only a note.
      pages: opts.grantedPages,
      assetIds: [],
      ...(previewSuggestion?.note ? { note: previewSuggestion.note.slice(0, 300) } : {}),
    },
    fieldEvidence: evidence,
  };
}

/**
 * The `offer.extract` job body: read evidence, ask the model (outside any transaction), check
 * what it cites, store a draft offer and propose claims, then compare the price with checkout.
 */
export async function runOfferExtraction(ctx: Ctx, productId: string, opts: { jobId?: string | null; signal?: AbortSignal } = {}): Promise<ExtractionResult> {
  const product = await ctx.db(async (tx) => {
    const [row] = await tx.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId))).limit(1);
    return row ?? null;
  });
  if (!product) throw new NotFoundError('Product');
  const { items, index } = await loadEvidence(ctx, productId);
  const productItems = items.filter((i) => i.role !== 'checkout');
  const documents = toDocuments(items);
  if (productItems.every((i) => i.segments.length === 0)) {
    return { offer: null, created: false, claimsCreated: 0, skipped: 'No readable product source yet.' };
  }

  const { data } = await generateJson(ctx, {
    purpose: 'evidence.offer',
    workflow: 'product_research',
    system: OFFER_SYSTEM,
    documents,
    instruction: `${OFFER_INSTRUCTION} The product is called "${product.name.replace(/["\n]/g, ' ')}".`,
    schema: OfferExtractionSchema,
    jobId: opts.jobId ?? null,
    signal: opts.signal,
  });

  const grantedPages = await grantedSamplePages(ctx, productId);
  const fields = buildOfferFields(product, data, index, items, { grantedPages, defaultCurrency: ctx.workspace.settings.currency });

  const { offer, created } = await ctx.db(async () => {
    const result = await createOfferDraft(ctx, productId, fields, { origin: 'ai', note: 'extracted from the product sources.' });
    await comparePrices(ctx, productId);
    return result;
  });

  const claimsCreated = await proposeClaims(ctx, product, offer, { items, index, documents, jobId: opts.jobId ?? null, signal: opts.signal });
  const fresh = await getOfferVersion(ctx, offer.id);
  return { offer: fresh ?? offer, created, claimsCreated };
}

/** Queue a fresh extraction of the offer from the current sources (owner or editor). */
export async function requestOfferExtraction(ctx: Ctx, productId: string): Promise<string> {
  requireRole(ctx, 'editor');
  const product = await ctx.db((tx) =>
    tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  if (!product[0]) throw new NotFoundError('Product');
  return enqueueOfferExtraction(ctx, productId, `manual:${ctx.now().toISOString().slice(0, 16)}`);
}
