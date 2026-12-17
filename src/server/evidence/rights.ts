/**
 * Rights (REQUIREMENTS P3, E6, I2, L6). A rights grant records who allowed what: sample pages of
 * a paid file, a likeness, a voice, music, a testimonial. A sample page becomes a public asset
 * only through an active grant that covers that page; without one the request is blocked.
 * Revoking a grant withdraws its public assets and holds everything that depends on it.
 */
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assets, offerVersions, rightsGrants, sources, sourceVersions } from '@/db/schema';
import type { RelRect } from '@/db/types';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import {
  actorLabel,
  createAsset,
  holdDependents,
  logActivity,
  readAsset,
  requireRole,
  setAssetPublic,
  upsertAttention,
  type Ctx,
} from '@/server/core';
import { cropImage, renderPdfPage } from '@/server/media';
import { grantedSamplePages } from './offers';
import type { AssetRow, RightsGrant, RightsKind } from './types';

const KINDS = ['sample_pages', 'asset', 'voice', 'likeness', 'music', 'testimonial', 'source'] as const;

const grantSchema = z.object({
  kind: z.enum(KINDS),
  productId: z.string().min(1).max(64).nullish(),
  /** What the right is about, e.g. `source` + source id, `presenter_version` + id, `asset` + id. */
  subjectType: z.string().min(1).max(40).nullish(),
  subjectId: z.string().min(1).max(64).nullish(),
  /** For sample pages: which pages may be shown publicly. */
  pages: z.array(z.number().int().min(1).max(10_000)).max(50).optional(),
  grantor: z.string().trim().min(1, 'Say who holds the right.').max(200),
  source: z.string().trim().min(1, 'Say how the right was obtained.').max(300),
  allowedUse: z.string().trim().min(1, 'Say what use is allowed.').max(500),
  expiresAt: z.date().nullish(),
  /**
   * What else the owner attested, kept with the grant (e.g. the attestation for a generated
   * fictional likeness and the provider requests that made it). Plain values only.
   */
  detail: z
    .record(
      z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/),
      z.union([z.string().max(500), z.number().finite(), z.boolean(), z.array(z.string().max(200)).max(100)]),
    )
    .refine((d) => Object.keys(d).length <= 20 && !('pages' in d) && !('subjectType' in d), 'Too many details, or a reserved key.')
    .optional(),
});
export type GrantRightsInput = z.input<typeof grantSchema>;

function isActive(grant: Pick<RightsGrant, 'status' | 'expiresAt'>, now: Date): boolean {
  return grant.status === 'active' && (!grant.expiresAt || grant.expiresAt.getTime() > now.getTime());
}

function pagesOf(grant: Pick<RightsGrant, 'detail'>): number[] {
  const list = Array.isArray(grant.detail.pages) ? (grant.detail.pages as unknown[]) : [];
  return list.filter((p): p is number => typeof p === 'number' && Number.isInteger(p));
}

/**
 * Record an owner's grant. New likenesses, voices and sample pages are the owner's call
 * (REQUIREMENTS P3, W2). For sample pages, the permitted pages of the product file are rendered
 * to public sample images right away.
 */
export async function grantRights(ctx: Ctx, input: GrantRightsInput): Promise<{ grant: RightsGrant; samples: AssetRow[] }> {
  requireRole(ctx, 'owner');
  const data = grantSchema.parse(input);
  if (data.kind === 'sample_pages') {
    if (!data.productId) throw new ValidationError('Choose the product the sample pages belong to.');
    if (!data.pages || data.pages.length === 0) throw new ValidationError('Choose at least one page that may be shown.', { fieldErrors: { pages: ['Choose pages.'] } });
  }
  if (data.expiresAt && data.expiresAt.getTime() <= ctx.now().getTime()) throw new ValidationError('The expiry date must be in the future.');

  const grant = await ctx.db(async (tx) => {
    let subjectId = data.subjectId ?? null;
    if (data.kind === 'sample_pages' && !subjectId) {
      // Default: the product's main file.
      const [file] = await tx
        .select({ id: sources.id })
        .from(sources)
        .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, data.productId!), eq(sources.role, 'file'), eq(sources.kind, 'pdf')))
        .orderBy(asc(sources.createdAt))
        .limit(1);
      if (!file) throw new ValidationError('Upload the product PDF before permitting sample pages.');
      subjectId = file.id;
    }
    const pages = data.pages ? [...new Set(data.pages)].sort((a, b) => a - b) : undefined;
    const [row] = await tx
      .insert(rightsGrants)
      .values({
        id: newId('rightsGrant'),
        workspaceId: ctx.workspaceId,
        subjectType: data.kind,
        subjectId,
        productId: data.productId ?? null,
        grantor: data.grantor,
        source: data.source,
        allowedUse: data.allowedUse,
        detail: {
          ...(data.detail ?? {}),
          ...(pages ? { pages } : {}),
          ...(data.subjectType ? { subjectType: data.subjectType } : data.kind === 'sample_pages' ? { subjectType: 'source' } : {}),
        },
        status: 'active',
        expiresAt: data.expiresAt ?? null,
        createdBy: actorLabel(ctx),
        createdAt: ctx.now(),
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'security',
      action: 'rights.granted',
      subjectType: 'rights_grant',
      subjectId: row!.id,
      productId: data.productId ?? null,
      summary: `Recorded ${describeGrant(row!)} from ${data.grantor}.`,
      detail: { kind: data.kind, allowedUse: data.allowedUse, pages: pages ?? null },
    });
    if (data.productId) await syncAllowedPreview(ctx, data.productId);
    return row!;
  });

  const samples: AssetRow[] = [];
  if (grant.subjectType === 'sample_pages') {
    for (const page of pagesOf(grant)) {
      try {
        samples.push(await renderSamplePage(ctx, { productId: grant.productId!, page }));
      } catch (error) {
        // The grant stands; a page that cannot be rendered is reported, not fatal.
        await logActivity(ctx, {
          workflow: 'security',
          action: 'rights.sample_render_failed',
          subjectType: 'rights_grant',
          subjectId: grant.id,
          productId: grant.productId,
          summary: `Could not render sample page ${page}: ${error instanceof Error ? error.message : 'unknown error'}`,
        });
      }
    }
  }
  return { grant, samples };
}

function describeGrant(grant: Pick<RightsGrant, 'subjectType' | 'detail'>): string {
  switch (grant.subjectType) {
    case 'sample_pages': {
      const pages = pagesOf(grant);
      return `permission to show ${pages.length === 1 ? 'page' : 'pages'} ${pages.join(' and ')} publicly`;
    }
    case 'voice':
      return 'a voice license';
    case 'likeness':
      return 'a likeness release';
    case 'music':
      return 'a music license';
    case 'testimonial':
      return 'a verified testimonial with permission';
    default:
      return `rights for ${grant.subjectType}`;
  }
}

/** Mirror active sample-page grants onto the live offer versions' allowed preview. */
async function syncAllowedPreview(ctx: Ctx, productId: string): Promise<void> {
  const pages = await grantedSamplePages(ctx, productId);
  await ctx.db(async (tx) => {
    const live = await tx
      .select({ id: offerVersions.id, allowedPreview: offerVersions.allowedPreview })
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId), sql`${offerVersions.status} <> 'superseded'`));
    const publicAssets = await tx
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.productId, productId), eq(assets.kind, 'sample_page'), eq(assets.publicOk, true)));
    for (const offer of live) {
      await tx
        .update(offerVersions)
        .set({ allowedPreview: { ...offer.allowedPreview, pages, assetIds: publicAssets.map((a) => a.id) } })
        .where(eq(offerVersions.id, offer.id));
    }
  });
}

/**
 * Revoke a grant (REQUIREMENTS L6): its public assets become private, and every draft, page,
 * post and campaign recorded as depending on the grant or on those assets is held.
 */
export async function revokeRights(ctx: Ctx, grantId: string, reason = 'The right was revoked.'): Promise<{ grant: RightsGrant; heldCount: number }> {
  requireRole(ctx, 'owner');
  const note = z.string().trim().min(1).max(300).parse(reason);
  return ctx.db(async (tx) => {
    const [grant] = await tx
      .select()
      .from(rightsGrants)
      .where(and(eq(rightsGrants.workspaceId, ctx.workspaceId), eq(rightsGrants.id, grantId)))
      .limit(1)
      .for('update');
    if (!grant) throw new NotFoundError('Rights grant');
    if (grant.status === 'revoked') return { grant, heldCount: 0 };
    return withdrawGrant(ctx, grant, 'revoked', note);
  });
}

/**
 * Take a grant out of use (revoked by the owner, or expired): status, private assets, holds on
 * everything that depends on it or its assets, the owner's queue. Inside the caller's
 * transaction, with the grant row locked.
 */
async function withdrawGrant(ctx: Ctx, grant: RightsGrant, mode: 'revoked' | 'expired', note: string): Promise<{ grant: RightsGrant; heldCount: number }> {
  return ctx.db(async (tx) => {
    const [updated] = await tx
      .update(rightsGrants)
      .set(mode === 'revoked' ? { status: 'revoked', revokedAt: ctx.now(), revokedBy: actorLabel(ctx) } : { status: 'expired' })
      .where(and(eq(rightsGrants.id, grant.id), eq(rightsGrants.workspaceId, ctx.workspaceId)))
      .returning();

    const covered = await tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.rightsGrantId, grant.id)));
    const what = describeGrant(grant);
    const reasonText = mode === 'revoked' ? `Rights revoked: ${what}. ${note}` : `Rights expired: ${what}. ${note}`;
    const reasonCode = mode === 'revoked' ? 'rights_revoked' : 'rights_expired';
    const held = new Set<string>();
    for (const h of await holdDependents(
      ctx,
      { type: 'rights_grant', id: grant.id },
      { reasonCode, reason: reasonText, detail: { grantId: grant.id }, causedByType: 'rights_grant', causedById: grant.id, workflow: 'security' },
    )) {
      held.add(`${h.subjectType}:${h.subjectId}`);
    }
    for (const asset of covered) {
      if (asset.publicOk) await setAssetPublic(ctx, asset.id, false);
      for (const h of await holdDependents(
        ctx,
        { type: 'asset', id: asset.id },
        { reasonCode, reason: reasonText, detail: { grantId: grant.id, assetId: asset.id }, causedByType: 'rights_grant', causedById: grant.id, workflow: 'security' },
      )) {
        held.add(`${h.subjectType}:${h.subjectId}`);
      }
    }
    if (grant.productId) await syncAllowedPreview(ctx, grant.productId);
    await logActivity(ctx, {
      workflow: 'security',
      action: `rights.${mode}`,
      subjectType: 'rights_grant',
      subjectId: grant.id,
      productId: grant.productId,
      summary: `${mode === 'revoked' ? 'Revoked' : 'Expired'} ${what}. ${held.size} dependent${held.size === 1 ? '' : 's'} held.`,
      detail: { held: [...held], assetsWithdrawn: covered.filter((a) => a.publicOk).map((a) => a.id), reason: note },
    });
    const title = mode === 'revoked' ? 'Rights revoked' : 'Rights expired';
    await upsertAttention(ctx, {
      kind: 'held',
      code: reasonCode,
      title,
      body: `${what.replace(/^./, (c) => c.toUpperCase())} ${mode === 'revoked' ? 'was revoked' : 'has expired'}. ${held.size === 0 ? 'Nothing depended on it.' : `${held.size} campaign item${held.size === 1 ? ' is' : 's are'} paused until you replace it.`}`,
      actionLabel: 'Review rights',
      actionHref: grant.productId ? `/app/products/${grant.productId}?tab=rights` : '/app/products',
      dedupeKey: `${reasonCode}:${grant.id}`,
      subjectType: 'rights_grant',
      subjectId: grant.id,
      productId: grant.productId,
    });
    return { grant: updated!, heldCount: held.size };
  });
}

/**
 * Withdraw every grant whose expiry date has passed (REQUIREMENTS E6, I2, L6): the same path as a
 * revocation, so expired sample pages stop being public and their dependents are held. Runs
 * before rights are read or relied on, in the source refresh job and before release; also safe
 * for a scheduler to call. Acts as the studio (the clock, not the reader, expires a grant), so
 * a viewer's page load can trigger it. Idempotent; cheap when nothing expired.
 */
export async function expireRightsGrants(ctx: Ctx, opts: { productId?: string | null } = {}): Promise<{ expired: string[]; heldCount: number }> {
  const now = ctx.now();
  const due = await ctx.db((tx) =>
    tx
      .select({ id: rightsGrants.id })
      .from(rightsGrants)
      .where(
        and(
          eq(rightsGrants.workspaceId, ctx.workspaceId),
          eq(rightsGrants.status, 'active'),
          sql`${rightsGrants.expiresAt} is not null and ${rightsGrants.expiresAt} <= ${now.toISOString()}::timestamptz`,
          ...(opts.productId ? [eq(rightsGrants.productId, opts.productId)] : []),
        ),
      ),
  );
  if (due.length === 0) return { expired: [], heldCount: 0 };
  const sys: Ctx = { ...ctx, actor: { type: 'system', id: null, role: null, name: 'Rights expiry' } };
  const expired: string[] = [];
  let heldCount = 0;
  for (const { id } of due) {
    await sys.db(async (tx) => {
      const [grant] = await tx
        .select()
        .from(rightsGrants)
        .where(and(eq(rightsGrants.workspaceId, ctx.workspaceId), eq(rightsGrants.id, id)))
        .limit(1)
        .for('update');
      // Another caller may have expired or revoked it meanwhile.
      if (!grant || grant.status !== 'active' || !grant.expiresAt || grant.expiresAt.getTime() > now.getTime()) return;
      const out = await withdrawGrant(sys, grant, 'expired', `It was allowed until ${grant.expiresAt.toISOString().slice(0, 10)}.`);
      expired.push(id);
      heldCount += out.heldCount;
    });
  }
  return { expired, heldCount };
}

export async function listRights(ctx: Ctx, filters: { productId?: string; kind?: RightsKind; activeOnly?: boolean } = {}): Promise<RightsGrant[]> {
  requireRole(ctx, 'viewer');
  await expireRightsGrants(ctx, { productId: filters.productId });
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(rightsGrants)
      .where(
        and(
          eq(rightsGrants.workspaceId, ctx.workspaceId),
          ...(filters.productId ? [eq(rightsGrants.productId, filters.productId)] : []),
          ...(filters.kind ? [eq(rightsGrants.subjectType, filters.kind)] : []),
        ),
      )
      .orderBy(desc(rightsGrants.createdAt), desc(rightsGrants.id)),
  );
  return filters.activeOnly ? rows.filter((r) => isActive(r, ctx.now())) : rows;
}

/**
 * Is there an active, unexpired grant of this kind for this subject? `kind` is the right
 * (`voice`, `likeness`, `music`, `sample_pages`, …); `subjectType` / `subjectId` name what it
 * is about. For sample pages pass `page` to ask about one page.
 */
export async function hasActiveGrant(
  ctx: Ctx,
  input: { kind: RightsKind; subjectType?: string | null; subjectId?: string | null; productId?: string | null; page?: number },
): Promise<boolean> {
  return (await findActiveGrant(ctx, input)) !== null;
}

export async function findActiveGrant(
  ctx: Ctx,
  input: { kind: RightsKind; subjectType?: string | null; subjectId?: string | null; productId?: string | null; page?: number },
): Promise<RightsGrant | null> {
  await expireRightsGrants(ctx, { productId: input.productId });
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(rightsGrants)
      .where(
        and(
          eq(rightsGrants.workspaceId, ctx.workspaceId),
          eq(rightsGrants.subjectType, input.kind),
          eq(rightsGrants.status, 'active'),
          ...(input.subjectId ? [eq(rightsGrants.subjectId, input.subjectId)] : []),
          ...(input.productId ? [eq(rightsGrants.productId, input.productId)] : []),
        ),
      )
      .orderBy(desc(rightsGrants.createdAt)),
  );
  const now = ctx.now();
  return (
    rows.find((g) => {
      if (!isActive(g, now)) return false;
      const about = typeof g.detail.subjectType === 'string' ? g.detail.subjectType : null;
      if (input.subjectType && about && about !== input.subjectType) return false;
      if (input.page !== undefined && !pagesOf(g).includes(input.page)) return false;
      return true;
    }) ?? null
  );
}

/* ───────────── sample pages ───────────── */

const sampleSchema = z.object({
  productId: z.string().min(1).max(64),
  page: z.number().int().min(1).max(10_000),
  crop: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0).max(1), h: z.number().gt(0).max(1) }).optional(),
  width: z.number().int().min(200).max(2160).optional(),
});

/**
 * Render a page of the product PDF (optionally cropped) to a public sample image. Blocked with
 * `missing_rights` unless an active sample-page grant covers that page (REQUIREMENTS E6, I2).
 * Idempotent per page, crop and grant.
 */
export async function renderSamplePage(ctx: Ctx, input: { productId: string; page: number; crop?: RelRect; width?: number }): Promise<AssetRow> {
  requireRole(ctx, 'owner');
  const data = sampleSchema.parse(input);
  const grant = await findActiveGrant(ctx, { kind: 'sample_pages', productId: data.productId, page: data.page });
  if (!grant) {
    throw new BlockedError('missing_rights', `Page ${data.page} is not approved for public use. The owner must permit it as a sample page first.`, {
      productId: data.productId,
      page: data.page,
    });
  }
  const file = await ctx.db(async (tx) => {
    const [row] = await tx
      .select({ source: sources, version: sourceVersions })
      .from(sources)
      .innerJoin(sourceVersions, eq(sourceVersions.id, sources.currentVersionId))
      .where(
        and(
          eq(sources.workspaceId, ctx.workspaceId),
          eq(sources.productId, data.productId),
          grant.subjectId ? eq(sources.id, grant.subjectId) : and(eq(sources.role, 'file'), eq(sources.kind, 'pdf')),
        ),
      )
      .limit(1);
    if (!row) return null;
    const [asset] = await tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.sourceVersionId, row.version.id), eq(assets.kind, 'source_file')))
      .limit(1);
    return asset ? { ...row, asset } : null;
  });
  if (!file) throw new ValidationError('The product PDF is not available. Upload it before rendering a sample page.');
  if (file.version.pageCount !== null && data.page > file.version.pageCount) {
    throw new ValidationError(`The file has ${file.version.pageCount} pages; there is no page ${data.page}.`);
  }

  const key = contentHash({ version: file.version.id, page: data.page, crop: data.crop ?? null, grant: grant.id, width: data.width ?? 1080 });
  const existing = await ctx.db((tx) =>
    tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.kind, 'sample_page'), eq(assets.rightsGrantId, grant.id), sql`${assets.meta}->>'renderKey' = ${key}`))
      .limit(1),
  );
  if (existing[0]) {
    if (!existing[0].publicOk) return setAssetPublic(ctx, existing[0].id, true);
    return existing[0];
  }

  const { bytes } = await readAsset(ctx, file.asset.id, { purpose: 'sample_render' });
  const rendered = await renderPdfPage(bytes, data.page, { width: data.width ?? 1080 });
  const image = data.crop ? await cropImage(rendered.png, data.crop) : rendered;
  return createAsset(ctx, {
    kind: 'sample_page',
    label: `${file.source.label}, page ${data.page}${data.crop ? ' (crop)' : ''}`,
    bytes: image.png,
    mime: 'image/png',
    productId: data.productId,
    publicOk: true,
    rightsGrantId: grant.id,
    sourceVersionId: file.version.id,
    pageNo: data.page,
    width: image.width,
    height: image.height,
    meta: { renderKey: key, ...(data.crop ? { crop: data.crop } : {}) },
  });
}

/**
 * Open a stored sample image to public use. Blocked with `missing_rights` unless an active
 * grant covers its page (REQUIREMENTS I2).
 */
export async function makeSamplePublic(ctx: Ctx, assetId: string): Promise<AssetRow> {
  requireRole(ctx, 'owner');
  const [asset] = await ctx.db((tx) =>
    tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.id, assetId)))
      .limit(1),
  );
  if (!asset) throw new NotFoundError('File');
  if (asset.kind !== 'sample_page' || !asset.productId || asset.pageNo === null) {
    throw new BlockedError('missing_rights', 'Only a sample page of a product file can be opened to the public here.');
  }
  const grant = await findActiveGrant(ctx, { kind: 'sample_pages', productId: asset.productId, page: asset.pageNo });
  if (!grant) throw new BlockedError('missing_rights', `Page ${asset.pageNo} is not approved for public use. The owner must permit it first.`, { assetId, page: asset.pageNo });
  await ctx.db((tx) => tx.update(assets).set({ rightsGrantId: grant.id }).where(eq(assets.id, asset.id)));
  return setAssetPublic(ctx, asset.id, true);
}

export interface SampleAsset {
  asset: AssetRow;
  page: number;
  grantId: string;
}

/** Public-ok sample images of a product whose grant is still active, by page. */
export async function listSampleAssets(ctx: Ctx, productId: string): Promise<SampleAsset[]> {
  requireRole(ctx, 'viewer');
  await expireRightsGrants(ctx, { productId });
  const rows = await ctx.db((tx) =>
    tx
      .select({ asset: assets, grant: rightsGrants })
      .from(assets)
      .innerJoin(rightsGrants, eq(rightsGrants.id, assets.rightsGrantId))
      .where(
        and(
          eq(assets.workspaceId, ctx.workspaceId),
          eq(assets.productId, productId),
          eq(assets.kind, 'sample_page'),
          eq(assets.publicOk, true),
          eq(rightsGrants.status, 'active'),
          or(isNull(rightsGrants.expiresAt), sql`${rightsGrants.expiresAt} > ${ctx.now().toISOString()}::timestamptz`),
        ),
      )
      .orderBy(asc(assets.pageNo), asc(assets.createdAt)),
  );
  return rows.filter((r) => r.asset.pageNo !== null && pagesOf(r.grant).includes(r.asset.pageNo)).map((r) => ({ asset: r.asset, page: r.asset.pageNo!, grantId: r.grant.id }));
}

/** All sample images of a product, public or not (for the rights tab). */
export async function listProductSamples(ctx: Ctx, productId: string): Promise<AssetRow[]> {
  requireRole(ctx, 'viewer');
  await expireRightsGrants(ctx, { productId });
  return ctx.db((tx) =>
    tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.productId, productId), inArray(assets.kind, ['sample_page'])))
      .orderBy(asc(assets.pageNo)),
  );
}
