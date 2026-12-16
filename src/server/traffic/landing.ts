/**
 * First-party landing pages and their immutable versions (REQUIREMENTS A2, X2, release 03/04).
 * A version never changes after it is written: an edit is a new version. Publishing makes one
 * version current and keeps the previous one for a one-step rollback.
 */
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '@/db/client';
import { experiments, landingPageVersions, landingPages, links } from '@/db/schema';
import type { LandingContent } from '@/db/types';
import { BlockedError, ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId, randomToken, slugify } from '@/lib/ids';
import { actorLabel, logActivity, requireRole, resolveAttention, setDependencies, upsertAttention, type Ctx, type DependencyRef } from '@/server/core';
import { readAssets, readClaims, readLiveOffer, readOfferVersion, readProduct, type OfferFacts } from './external-reads';

export type LandingPage = typeof landingPages.$inferSelect;
export type LandingPageVersion = typeof landingPageVersions.$inferSelect;

const SECTION = z.enum(['headline', 'sample', 'contents', 'cta', 'faq']);
const text = (maxLen: number) => z.string().trim().min(1).max(maxLen);

export const landingContentSchema = z.object({
  headline: text(140),
  subhead: z.string().trim().max(300).optional(),
  order: z
    .array(SECTION)
    .min(1)
    .max(5)
    .refine((list) => new Set(list).size === list.length, 'Each section may appear once.')
    .refine((list) => list.includes('cta'), 'The page needs its call to action.'),
  bullets: z.array(z.object({ text: text(240), claimId: z.string().max(64).optional() })).max(12),
  sampleAssetIds: z.array(z.string().min(1).max(64)).max(4),
  sampleCaption: z.string().trim().max(240).optional(),
  ctaLabel: text(60),
  showPrice: z.boolean(),
  deliveryNote: z.string().trim().max(300).optional(),
  faq: z.array(z.object({ q: text(200), a: text(600), claimId: z.string().max(64).optional() })).max(10),
}) satisfies z.ZodType<LandingContent>;

export const DEFAULT_ORDER: LandingContent['order'] = ['headline', 'sample', 'contents', 'cta', 'faq'];

function parseContent(raw: unknown): LandingContent {
  const parsed = landingContentSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ValidationError(issue ? `${issue.path.join('.') || 'content'}: ${issue.message}` : 'Check the page content.');
  }
  return parsed.data;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/**
 * Rules for what a version may show: every sample image is approved for the public, every
 * cited claim is approved and usable in copy. Returns the cited claim ids.
 */
async function checkVersionContent(tx: Tx, ctx: Ctx, productId: string, content: LandingContent): Promise<string[]> {
  const assetIds = [...new Set(content.sampleAssetIds)];
  if (assetIds.length > 0) {
    const found = await readAssets(tx, ctx.workspaceId, assetIds);
    const byId = new Map(found.map((a) => [a.id, a]));
    for (const id of assetIds) {
      const asset = byId.get(id);
      if (!asset) throw new NotFoundError('Sample image');
      if (!asset.publicOk) {
        throw new BlockedError('asset_not_public', `"${asset.label || asset.kind}" is not approved for public pages. Only approved samples can appear.`, {
          assetId: id,
        });
      }
    }
  }
  const claimIds = [
    ...new Set([...content.bullets.map((b) => b.claimId), ...content.faq.map((f) => f.claimId)].filter((id): id is string => Boolean(id))),
  ];
  if (claimIds.length > 0) {
    const found = await readClaims(tx, ctx.workspaceId, claimIds);
    const byId = new Map(found.map((c) => [c.id, c]));
    for (const id of claimIds) {
      const claim = byId.get(id);
      if (!claim || claim.productId !== productId) throw new NotFoundError('Claim');
      const usable = claim.reviewStatus === 'approved' && ['use', 'show_example', 'rewrite'].includes(claim.disposition);
      if (!usable) throw new BlockedError('claim_not_approved', 'The page cites a claim that is not approved for use in copy.', { claimId: id });
    }
  }
  return claimIds;
}

async function writeVersion(
  tx: Tx,
  ctx: Ctx,
  page: Pick<LandingPage, 'id' | 'productId'>,
  offerVersionId: string,
  content: LandingContent,
  label: string | undefined,
): Promise<LandingPageVersion> {
  const claimIds = await checkVersionContent(tx, ctx, page.productId, content);
  const hash = contentHash({ offerVersionId, content });
  for (let attempt = 0; attempt < 5; attempt++) {
    const [{ n } = { n: 0 }] = await tx
      .select({ n: max(landingPageVersions.versionNo) })
      .from(landingPageVersions)
      .where(and(eq(landingPageVersions.landingPageId, page.id), eq(landingPageVersions.workspaceId, ctx.workspaceId)));
    const versionNo = Number(n ?? 0) + 1;
    const [row] = await tx
      .insert(landingPageVersions)
      .values({
        id: newId('landingPageVersion'),
        workspaceId: ctx.workspaceId,
        landingPageId: page.id,
        versionNo,
        label: (label?.trim() || String.fromCharCode(64 + Math.min(versionNo, 26))).slice(0, 24),
        content,
        offerVersionId,
        claimIds,
        contentHash: hash,
        status: 'draft',
        createdBy: actorLabel(ctx),
        createdAt: ctx.now(),
      })
      .onConflictDoNothing()
      .returning();
    if (row) {
      const deps: DependencyRef[] = [
        { type: 'offer_version', id: offerVersionId },
        ...claimIds.map((id) => ({ type: 'claim' as const, id })),
        ...content.sampleAssetIds.map((id) => ({ type: 'asset' as const, id })),
      ];
      // A page that states the price depends on the price field: a price conflict holds it.
      if (content.showPrice) deps.push({ type: 'offer_field', id: offerVersionId, key: 'price' });
      await setDependencies(ctx, { dependentType: 'landing_page_version', dependentId: row.id }, deps);
      return row;
    }
  }
  throw new ConflictError('Another version was saved at the same moment. Try again.');
}

export interface CreateLandingPageInput {
  productId: string;
  offerVersionId: string;
  slug?: string | null;
  content: LandingContent;
  label?: string;
}

/** Create a landing page with its first version (a draft until published). Editors and owners. */
export async function createLandingPage(
  ctx: Ctx,
  input: CreateLandingPageInput,
): Promise<{ page: LandingPage; version: LandingPageVersion }> {
  requireRole(ctx, 'editor');
  const content = parseContent(input.content);
  const wantedSlug = input.slug?.trim().toLowerCase() || null;
  if (wantedSlug && !SLUG_RE.test(wantedSlug)) {
    throw new ValidationError('The page address may use lowercase letters, digits and hyphens.', { fieldErrors: { slug: ['Use lowercase letters, digits and hyphens.'] } });
  }
  return ctx.db(async (tx) => {
    const offer = await readOfferVersion(tx, ctx.workspaceId, input.offerVersionId);
    if (!offer || offer.productId !== input.productId) throw new NotFoundError('Offer version');
    const product = await readProduct(tx, ctx.workspaceId, input.productId);
    if (!product) throw new NotFoundError('Product');

    let page: LandingPage | undefined;
    const base = wantedSlug ?? slugify(product.name, 40);
    for (let attempt = 0; attempt < 20 && !page; attempt++) {
      const slug = attempt === 0 ? base : `${base.slice(0, 40)}-${randomToken(4)}`;
      [page] = await tx
        .insert(landingPages)
        .values({
          id: newId('landingPage'),
          workspaceId: ctx.workspaceId,
          productId: product.id,
          offerVersionId: offer.id,
          slug,
          status: 'draft',
          isDemo: ctx.workspace.isDemo,
          createdBy: actorLabel(ctx),
          createdAt: ctx.now(),
          updatedAt: ctx.now(),
        })
        .onConflictDoNothing({ target: landingPages.slug })
        .returning();
      if (!page && wantedSlug) throw new ConflictError(`The address /p/${wantedSlug} is already taken. Choose another.`);
    }
    if (!page) throw new ConflictError('Could not find a free page address. Enter one yourself.');
    const version = await writeVersion(tx, ctx, page, offer.id, content, input.label);
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'landing_page.created',
      subjectType: 'landing_page',
      subjectId: page.id,
      summary: `Created landing page /p/${page.slug} with draft version ${version.label}.`,
      detail: { versionId: version.id, offerVersionId: offer.id },
      productId: product.id,
    });
    return { page, version };
  });
}

async function lockPage(tx: Tx, ctx: Ctx, landingPageId: string): Promise<LandingPage> {
  const [page] = await tx
    .select()
    .from(landingPages)
    .where(and(eq(landingPages.id, landingPageId), eq(landingPages.workspaceId, ctx.workspaceId)))
    .limit(1)
    .for('update');
  if (!page) throw new NotFoundError('Landing page');
  return page;
}

async function readVersion(tx: Tx, ctx: Ctx, versionId: string): Promise<LandingPageVersion> {
  const [version] = await tx
    .select()
    .from(landingPageVersions)
    .where(and(eq(landingPageVersions.id, versionId), eq(landingPageVersions.workspaceId, ctx.workspaceId)))
    .limit(1);
  if (!version) throw new NotFoundError('Landing page version');
  return version;
}

/**
 * The offer a new version sells: the one asked for, else the page's offer, unless that offer
 * was replaced: then the product's current offer, so the page keeps its slug and links (F2).
 */
async function offerForNewVersion(tx: Tx, ctx: Ctx, page: LandingPage, requested: string | undefined): Promise<OfferFacts> {
  if (requested) {
    const offer = await readOfferVersion(tx, ctx.workspaceId, requested);
    if (!offer || offer.productId !== page.productId) throw new NotFoundError('Offer version');
    if (offer.status === 'superseded') throw new ConflictError('That offer version was replaced by a newer one. Choose the current offer.');
    return offer;
  }
  const current = await readOfferVersion(tx, ctx.workspaceId, page.offerVersionId);
  if (current && current.status !== 'superseded') return current;
  const live = await readLiveOffer(tx, ctx.workspaceId, page.productId);
  if (live) return live;
  if (!current) throw new NotFoundError('Offer version');
  return current;
}

/**
 * Save an edit as a new draft version. Editors and owners. It sells the page's offer, or the
 * product's current offer once the page's offer was replaced (or `offerVersionId` if given).
 */
export async function addLandingPageVersion(
  ctx: Ctx,
  landingPageId: string,
  input: { content: LandingContent; label?: string; offerVersionId?: string },
): Promise<LandingPageVersion> {
  requireRole(ctx, 'editor');
  const content = parseContent(input.content);
  return ctx.db(async (tx) => {
    const page = await lockPage(tx, ctx, landingPageId);
    if (page.status === 'archived') throw new ConflictError('This page is archived.');
    const offer = await offerForNewVersion(tx, ctx, page, input.offerVersionId);
    const version = await writeVersion(tx, ctx, page, offer.id, content, input.label);
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'landing_page.version_added',
      subjectType: 'landing_page_version',
      subjectId: version.id,
      summary: `Saved draft version ${version.label} of /p/${page.slug}${offer.id === page.offerVersionId ? '' : ` for offer version ${offer.versionNo}`}.`,
      detail: { offerVersionId: offer.id },
      productId: page.productId,
    });
    return version;
  });
}

/** Approve a version for public use without making it current (e.g. as a test variant). Owner only. */
export async function approveLandingPageVersion(ctx: Ctx, versionId: string): Promise<LandingPageVersion> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const version = await readVersion(tx, ctx, versionId);
    const page = await lockPage(tx, ctx, version.landingPageId);
    if (version.status === 'on_hold') throw new BlockedError('held', 'This version is on hold. Resolve the hold first.');
    if (version.status === 'retired') throw new ConflictError('This version was retired.');
    if (version.status === 'approved') return version;
    await checkVersionContent(tx, ctx, page.productId, version.content);
    const [after] = await tx
      .update(landingPageVersions)
      .set({ status: 'approved', approvedBy: actorLabel(ctx), approvedAt: ctx.now() })
      .where(and(eq(landingPageVersions.id, version.id), eq(landingPageVersions.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'landing_page.version_approved',
      subjectType: 'landing_page_version',
      subjectId: version.id,
      summary: `Approved version ${version.label} of /p/${page.slug} for public use.`,
      productId: page.productId,
    });
    return after!;
  });
}

async function runningExperimentOf(tx: Tx, ctx: Ctx, landingPageId: string) {
  const [row] = await tx
    .select({ id: experiments.id, name: experiments.name })
    .from(experiments)
    .where(
      and(
        eq(experiments.workspaceId, ctx.workspaceId),
        eq(experiments.landingPageId, landingPageId),
        inArray(experiments.status, ['running', 'waiting_window']),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Make one version the page visitors see. The version is approved on the way (the owner is
 * publishing it); the version it replaces is kept for rollback. Owner only.
 */
export async function publishLandingPageVersion(ctx: Ctx, versionId: string, opts: { reason?: string; allowDuringTest?: boolean } = {}): Promise<LandingPage> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const version = await readVersion(tx, ctx, versionId);
    const page = await lockPage(tx, ctx, version.landingPageId);
    if (page.status === 'archived') throw new ConflictError('This page is archived.');
    if (page.status === 'on_hold') throw new BlockedError('held', 'This page is on hold. Resolve the hold before publishing.');
    if (version.status === 'on_hold') throw new BlockedError('held', 'This version is on hold. Resolve the hold before publishing.');
    if (version.status === 'retired') throw new ConflictError('This version was retired.');
    if (!opts.allowDuringTest) {
      const running = await runningExperimentOf(tx, ctx, page.id);
      if (running) throw new ConflictError(`The test "${running.name}" is running on this page. Stop or finish it before publishing another version.`);
    }
    if (page.currentVersionId === version.id && page.status === 'published') return page;

    const offerVersionId = version.offerVersionId ?? page.offerVersionId;
    const offer = await readOfferVersion(tx, ctx.workspaceId, offerVersionId);
    if (!offer) throw new NotFoundError('Offer version');
    if (offer.status === 'on_hold') throw new BlockedError('held', 'The offer of this page is on hold. Resolve the hold before publishing.');
    if (offer.status !== 'approved') {
      throw new ConflictError(
        offer.status === 'superseded'
          ? 'This version is for an offer that was replaced by a newer version. Save a new version of the page: it uses the current offer.'
          : 'The offer of this page is not approved yet. Approve the offer before publishing the page.',
      );
    }

    await checkVersionContent(tx, ctx, page.productId, version.content);
    if (version.status !== 'approved') {
      await tx
        .update(landingPageVersions)
        .set({ status: 'approved', approvedBy: actorLabel(ctx), approvedAt: ctx.now() })
        .where(and(eq(landingPageVersions.id, version.id), eq(landingPageVersions.workspaceId, ctx.workspaceId)));
    }
    const [after] = await tx
      .update(landingPages)
      .set({
        // The page sells the offer of the version it serves.
        offerVersionId: offer.id,
        currentVersionId: version.id,
        previousVersionId: page.currentVersionId && page.currentVersionId !== version.id ? page.currentVersionId : page.previousVersionId,
        status: 'published',
        updatedAt: ctx.now(),
      })
      .where(and(eq(landingPages.id, page.id), eq(landingPages.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'landing_page.published',
      subjectType: 'landing_page',
      subjectId: page.id,
      summary: `Published version ${version.label} of /p/${page.slug}.${opts.reason ? ` ${opts.reason}` : ''}`,
      detail: { versionId: version.id, previousVersionId: page.currentVersionId, offerVersionId: offer.id },
      productId: page.productId,
    });
    await resolveAttention(ctx, offerReplacedKey(page.id));
    return after!;
  });
}

/**
 * Put the previously served version back (release 04 exit test: rollback restores the prior
 * page). The two swap places, so a second rollback undoes the first. A running test on the
 * page is paused. Owner only.
 */
export async function rollbackLandingPage(ctx: Ctx, landingPageId: string, opts: { reason?: string } = {}): Promise<LandingPage> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const page = await lockPage(tx, ctx, landingPageId);
    if (!page.previousVersionId) throw new ConflictError('There is no earlier version to go back to.');
    const previous = await readVersion(tx, ctx, page.previousVersionId);
    if (previous.status === 'on_hold') throw new BlockedError('held', 'The earlier version is on hold, so it cannot be restored.');
    if (previous.status === 'retired') throw new ConflictError('The earlier version was retired.');
    const previousOffer = await readOfferVersion(tx, ctx.workspaceId, previous.offerVersionId ?? page.offerVersionId);
    if (previousOffer?.status === 'superseded') {
      throw new ConflictError('The earlier version is for an offer that was replaced, so it could not sell. Publish a version for the current offer instead.');
    }

    const running = await tx
      .update(experiments)
      .set({ status: 'paused', pauseReason: 'The page was rolled back.', updatedAt: ctx.now() })
      .where(and(eq(experiments.workspaceId, ctx.workspaceId), eq(experiments.landingPageId, page.id), eq(experiments.status, 'running')))
      .returning({ id: experiments.id });

    const [after] = await tx
      .update(landingPages)
      .set({ offerVersionId: previousOffer?.id ?? page.offerVersionId, currentVersionId: previous.id, previousVersionId: page.currentVersionId, updatedAt: ctx.now() })
      .where(and(eq(landingPages.id, page.id), eq(landingPages.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'landing_page.rolled_back',
      subjectType: 'landing_page',
      subjectId: page.id,
      summary: `Rolled /p/${page.slug} back to version ${previous.label}.${opts.reason ? ` ${opts.reason}` : ''}`,
      detail: { restoredVersionId: previous.id, replacedVersionId: page.currentVersionId, pausedExperiments: running.map((r) => r.id) },
      productId: page.productId,
    });
    return after!;
  });
}

/** Dedupe key of the queue item that says a published page is on a replaced offer. */
export function offerReplacedKey(landingPageId: string): string {
  return `landing_offer_replaced:${landingPageId}`;
}

/**
 * The offer a published page sells was replaced: the page cannot take orders until a version for
 * the current offer is published. Tell the owner, once per page (resolved by that publish).
 */
export async function flagPagesOnReplacedOffer(ctx: Ctx, event: { productId: string; offerVersionId: string; versionNo: number }): Promise<number> {
  return ctx.db(async (tx) => {
    const pages = await tx
      .select({ id: landingPages.id, slug: landingPages.slug })
      .from(landingPages)
      .where(
        and(
          eq(landingPages.workspaceId, ctx.workspaceId),
          eq(landingPages.offerVersionId, event.offerVersionId),
          inArray(landingPages.status, ['published', 'on_hold']),
        ),
      );
    for (const page of pages) {
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'landing_offer_replaced',
        title: `/p/${page.slug} sells a replaced offer`,
        body:
          `Offer version ${event.versionNo} of this page was replaced, so the page shows no price and takes no orders. ` +
          'Once the current offer is approved, save a new version of the page (it uses the current offer) and publish it. The address and its links stay the same.',
        actionLabel: 'Open page',
        actionHref: `/app/pages/${page.id}`,
        dedupeKey: offerReplacedKey(page.id),
        subjectType: 'landing_page',
        subjectId: page.id,
        productId: event.productId,
      });
    }
    return pages.length;
  });
}

export interface LandingPageDetail {
  page: LandingPage;
  versions: LandingPageVersion[];
  current: LandingPageVersion | null;
  previous: LandingPageVersion | null;
  offer: OfferFacts | null;
  linkCount: number;
}

export async function getLandingPage(ctx: Ctx, id: string): Promise<LandingPageDetail | null> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const [page] = await tx
      .select()
      .from(landingPages)
      .where(and(eq(landingPages.id, id), eq(landingPages.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!page) return null;
    const versions = await tx
      .select()
      .from(landingPageVersions)
      .where(and(eq(landingPageVersions.landingPageId, page.id), eq(landingPageVersions.workspaceId, ctx.workspaceId)))
      .orderBy(desc(landingPageVersions.versionNo));
    const offer = await readOfferVersion(tx, ctx.workspaceId, page.offerVersionId);
    const pageLinks = await tx
      .select({ id: links.id })
      .from(links)
      .where(and(eq(links.workspaceId, ctx.workspaceId), eq(links.landingPageId, page.id)));
    return {
      page,
      versions,
      current: versions.find((v) => v.id === page.currentVersionId) ?? null,
      previous: versions.find((v) => v.id === page.previousVersionId) ?? null,
      offer,
      linkCount: pageLinks.length,
    };
  });
}

export interface LandingPageSummary extends LandingPage {
  currentLabel: string | null;
  versionCount: number;
}

export async function listLandingPages(ctx: Ctx): Promise<LandingPageSummary[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const pages = await tx
      .select()
      .from(landingPages)
      .where(eq(landingPages.workspaceId, ctx.workspaceId))
      .orderBy(desc(landingPages.createdAt), asc(landingPages.slug));
    if (pages.length === 0) return [];
    const versions = await tx
      .select({ id: landingPageVersions.id, landingPageId: landingPageVersions.landingPageId, label: landingPageVersions.label })
      .from(landingPageVersions)
      .where(eq(landingPageVersions.workspaceId, ctx.workspaceId));
    return pages.map((page) => {
      const mine = versions.filter((v) => v.landingPageId === page.id);
      return { ...page, currentLabel: mine.find((v) => v.id === page.currentVersionId)?.label ?? null, versionCount: mine.length };
    });
  });
}

/** Starting content for a new page, built from the offer's own facts (no model call). */
export function draftContentFromOffer(offer: Pick<OfferFacts, 'title' | 'summary' | 'contents'>): LandingContent {
  return {
    headline: offer.title.slice(0, 140) || 'See what is inside',
    subhead: offer.summary ? offer.summary.slice(0, 300) : undefined,
    order: [...DEFAULT_ORDER],
    bullets: offer.contents.slice(0, 6).map((line) => ({ text: line.slice(0, 240) })),
    sampleAssetIds: [],
    ctaLabel: 'Get it now',
    showPrice: true,
    faq: [],
  };
}
