/**
 * Products and the product record (REQUIREMENTS S1, L3).
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { assets, claims, conflicts, offerVersions, products, rightsGrants, sources, sourceVersions } from '@/db/schema';
import type { ProductHealth } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId, slugify } from '@/lib/ids';
import { DAY } from '@/lib/time';
import { actorLabel, getAsset, logActivity, requireRole, type Ctx } from '@/server/core';
import { expireRightsGrants } from './rights';
import { REFRESH_INTERVAL_DAYS, scannedPagesOf, type Claim, type Conflict, type OfferVersion, type Product, type RightsGrant, type Source, type SourceVersion } from './types';

const createSchema = z.object({
  name: z.string().trim().min(1, 'Enter the product name.').max(120, 'Keep the name under 120 characters.'),
  mode: z.enum(['promotion', 'creation']).default('promotion'),
  kind: z.enum(['document', 'software', 'physical', 'affiliate', 'concept']).default('document'),
  ownerNote: z.string().trim().max(1000).optional(),
  ownerLabel: z.string().trim().min(1).max(120).optional(),
  commercialRelationship: z.enum(['seller_owned', 'affiliate', 'sponsored', 'none']).optional(),
  isDemo: z.boolean().optional(),
});

export type CreateProductInput = z.input<typeof createSchema>;

/**
 * A new product in this workspace. Starts as a draft: the owner approves its offer before
 * anything about it is released (REQUIREMENTS W2). The slug is unique within the workspace.
 */
export async function createProduct(ctx: Ctx, input: CreateProductInput): Promise<Product> {
  requireRole(ctx, 'editor');
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the product details.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  const data = parsed.data;
  const id = newId('product');
  const base = slugify(data.name, 40);

  return ctx.db(async (tx) => {
    // Lowest free slug: "monday-map", "monday-map-2", …
    const taken = await tx
      .select({ slug: products.slug })
      .from(products)
      .where(and(eq(products.workspaceId, ctx.workspaceId), sql`(${products.slug} = ${base} or ${products.slug} like ${`${base}-%`})`));
    const used = new Set(taken.map((r) => r.slug));
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;

    const [row] = await tx
      .insert(products)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        name: data.name,
        slug,
        mode: data.mode,
        kind: data.kind,
        status: 'draft',
        ownerLabel: data.ownerLabel ?? (ctx.actor.type === 'user' ? ctx.actor.name : 'Owner'),
        commercialRelationship: data.commercialRelationship ?? (data.kind === 'affiliate' ? 'affiliate' : 'seller_owned'),
        health: 'current',
        isDemo: data.isDemo ?? ctx.workspace.isDemo,
        createdBy: actorLabel(ctx),
        createdAt: ctx.now(),
        updatedAt: ctx.now(),
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'product.created',
      subjectType: 'product',
      subjectId: id,
      productId: id,
      summary: `Added the product "${data.name}" (${data.mode === 'creation' ? 'create a product' : 'promote a product'}).`,
      detail: { mode: data.mode, kind: data.kind, ...(data.ownerNote ? { ownerNote: data.ownerNote } : {}) },
    });
    return row!;
  });
}

/** One product of this workspace, or null. */
export async function getProduct(ctx: Ctx, productId: string): Promise<Product | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

/** Like getProduct, but throws NotFoundError. */
export async function requireProduct(ctx: Ctx, productId: string): Promise<Product> {
  const product = await getProduct(ctx, productId);
  if (!product) throw new NotFoundError('Product');
  return product;
}

/**
 * Status shown for a product (REQUIREMENTS L3): `failed` when its last refresh failed,
 * `overdue` when a web source has not been checked within the refresh interval, `changed`
 * when a source changed since it was reviewed, else `current`.
 */
export function effectiveHealth(product: Pick<Product, 'health'>, productSources: Pick<Source, 'kind' | 'status' | 'lastCheckedAt'>[], now: Date): ProductHealth {
  if (product.health === 'failed' || productSources.some((s) => s.status === 'failed')) return 'failed';
  const cutoff = now.getTime() - REFRESH_INTERVAL_DAYS * DAY;
  const overdue = productSources.some((s) => s.kind === 'url' && (!s.lastCheckedAt || s.lastCheckedAt.getTime() < cutoff));
  if (overdue) return 'overdue';
  if (product.health === 'changed' || productSources.some((s) => s.status === 'changed')) return 'changed';
  return 'current';
}

export interface ProductSummary {
  product: Product;
  health: ProductHealth;
  sourceCount: number;
  openConflicts: number;
  currentOffer: Pick<OfferVersion, 'id' | 'versionNo' | 'status' | 'priceMinor' | 'currency' | 'priceCopySuppressed'> | null;
}

/** Products of this workspace, newest first, with what the list needs for status chips. */
export async function listProducts(ctx: Ctx, filters: { mode?: Product['mode']; includeArchived?: boolean } = {}): Promise<ProductSummary[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.workspaceId, ctx.workspaceId),
          ...(filters.mode ? [eq(products.mode, filters.mode)] : []),
          ...(filters.includeArchived ? [] : [sql`${products.status} <> 'archived'`]),
        ),
      )
      .orderBy(desc(products.createdAt), desc(products.id));
    if (rows.length === 0) return [];
    const ids = rows.map((p) => p.id);
    const srcRows = await tx
      .select({ productId: sources.productId, kind: sources.kind, status: sources.status, lastCheckedAt: sources.lastCheckedAt })
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), inArray(sources.productId, ids)));
    const conflictRows = await tx
      .select({ productId: conflicts.productId, n: sql<number>`count(*)::int` })
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), inArray(conflicts.productId, ids), eq(conflicts.status, 'open')))
      .groupBy(conflicts.productId);
    const offers = await tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), inArray(offerVersions.productId, ids), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(desc(offerVersions.versionNo));
    return rows.map((product) => {
      const mine = srcRows.filter((s) => s.productId === product.id);
      const productOffers = offers.filter((o) => o.productId === product.id);
      const current = productOffers.find((o) => o.status === 'approved') ?? productOffers[0] ?? null;
      return {
        product,
        health: effectiveHealth(product, mine, ctx.now()),
        sourceCount: mine.length,
        openConflicts: Number(conflictRows.find((c) => c.productId === product.id)?.n ?? 0),
        currentOffer: current
          ? {
              id: current.id,
              versionNo: current.versionNo,
              status: current.status,
              priceMinor: current.priceMinor,
              currency: current.currency,
              priceCopySuppressed: current.priceCopySuppressed,
            }
          : null,
      };
    });
  });
}

export interface SourceOverview {
  source: Source;
  current: SourceVersion | null;
  /** Last version a person reviewed; stays visible when a refresh fails (REQUIREMENTS L6). */
  reviewed: SourceVersion | null;
  versionCount: number;
  scannedPages: number[];
  injectionFlagCount: number;
}

export interface ProductRecord {
  product: Product;
  health: ProductHealth;
  owner: string;
  sources: SourceOverview[];
  lastSuccessfulRefreshAt: Date | null;
  currentOffer: OfferVersion | null;
  approvedClaims: Claim[];
  restrictedClaims: Claim[];
  staleClaims: Claim[];
  /** Active testimonial rights: the only testimonials copy may use. */
  verifiedTestimonials: RightsGrant[];
  rights: RightsGrant[];
  openConflicts: Conflict[];
  destination: { url: string | null; status: 'ok' | 'changed' | 'failed' | 'unchecked' | 'missing'; checkedAt: Date | null; note: string | null };
  checkout: { status: 'ok' | 'price_mismatch' | 'failed' | 'unchecked' | 'missing'; priceMinor: number | null; currency: string | null; note: string | null };
}

/** Everything the product record page shows (REQUIREMENTS L3), in one read. */
export async function getProductRecord(ctx: Ctx, productId: string): Promise<ProductRecord> {
  requireRole(ctx, 'viewer');
  await expireRightsGrants(ctx, { productId });
  return ctx.db(async (tx) => {
    const [product] = await tx
      .select()
      .from(products)
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!product) throw new NotFoundError('Product');

    const srcRows = await tx
      .select()
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, productId)))
      .orderBy(asc(sources.createdAt), asc(sources.id));
    const versionRows = srcRows.length
      ? await tx
          .select()
          .from(sourceVersions)
          .where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), inArray(sourceVersions.sourceId, srcRows.map((s) => s.id))))
          .orderBy(desc(sourceVersions.versionNo))
      : [];
    const overview: SourceOverview[] = srcRows.map((source) => {
      const mine = versionRows.filter((v) => v.sourceId === source.id);
      const current = mine.find((v) => v.id === source.currentVersionId) ?? mine[0] ?? null;
      const reviewed = mine.find((v) => v.id === source.reviewedVersionId) ?? null;
      return {
        source,
        current,
        reviewed,
        versionCount: mine.length,
        scannedPages: current ? scannedPagesOf(current) : [],
        injectionFlagCount: current ? current.injectionFlags.length : 0,
      };
    });

    const offers = await tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(desc(offerVersions.versionNo));
    const currentOffer = offers.find((o) => o.status === 'approved') ?? offers[0] ?? null;

    const claimRows = await tx
      .select()
      .from(claims)
      .where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.productId, productId)))
      .orderBy(asc(claims.createdAt), asc(claims.id));
    const rights = await tx
      .select()
      .from(rightsGrants)
      .where(and(eq(rightsGrants.workspaceId, ctx.workspaceId), eq(rightsGrants.productId, productId)))
      .orderBy(desc(rightsGrants.createdAt));
    const open = await tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, productId), eq(conflicts.status, 'open')))
      .orderBy(asc(conflicts.createdAt));

    const okTimes = srcRows.map((s) => s.lastCheckedAt).filter((d): d is Date => d !== null && d !== undefined);
    const lastOk = product.lastRefreshOkAt ?? (okTimes.length ? new Date(Math.max(...okTimes.map((d) => d.getTime()))) : null);

    const checkoutSources = overview.filter((o) => o.source.role === 'checkout');
    const pageSources = overview.filter((o) => o.source.kind === 'url' && o.source.role !== 'checkout');
    const checkoutUrl = currentOffer?.checkoutUrl ?? checkoutSources.find((c) => c.source.url)?.source.url ?? null;
    const destSource = checkoutSources.find((c) => c.source.kind === 'url') ?? pageSources[0] ?? null;
    const destination: ProductRecord['destination'] = !destSource
      ? { url: checkoutUrl, status: checkoutUrl ? 'unchecked' : 'missing', checkedAt: null, note: null }
      : {
          url: destSource.source.url ?? checkoutUrl,
          status: destSource.source.status === 'failed' ? 'failed' : destSource.source.status === 'changed' ? 'changed' : destSource.source.lastCheckedAt ? 'ok' : 'unchecked',
          checkedAt: destSource.source.lastCheckedAt,
          note: destSource.source.lastError,
        };

    const latestCheckout = checkoutSources
      .map((c) => c.current)
      .filter((v): v is SourceVersion => v !== null)
      .sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0];
    const checkoutPrice = latestCheckout?.detectedPrices[0] ?? null;
    const priceConflict = open.find((c) => c.field === 'price');
    const checkout: ProductRecord['checkout'] =
      checkoutSources.length === 0
        ? { status: 'missing', priceMinor: null, currency: null, note: 'No checkout page or checkout price has been added.' }
        : {
            status: priceConflict
              ? 'price_mismatch'
              : checkoutSources.some((c) => c.source.status === 'failed')
                ? 'failed'
                : checkoutPrice
                  ? 'ok'
                  : 'unchecked',
            priceMinor: checkoutPrice?.amountMinor ?? null,
            currency: checkoutPrice?.currency ?? null,
            note: priceConflict ? 'The checkout price differs from the file. Price copy is suppressed until you choose.' : null,
          };

    return {
      product,
      health: effectiveHealth(product, srcRows, ctx.now()),
      owner: product.ownerLabel,
      sources: overview,
      lastSuccessfulRefreshAt: lastOk,
      currentOffer,
      approvedClaims: claimRows.filter((c) => c.reviewStatus === 'approved' && c.evidenceStatus !== 'stale'),
      restrictedClaims: claimRows.filter((c) => c.reviewStatus === 'restricted'),
      staleClaims: claimRows.filter((c) => c.evidenceStatus === 'stale'),
      verifiedTestimonials: rights.filter((r) => r.subjectType === 'testimonial' && r.status === 'active' && (!r.expiresAt || r.expiresAt.getTime() > ctx.now().getTime())),
      rights,
      openConflicts: open,
      destination,
      checkout,
    };
  });
}

export interface DeliverableFile {
  assetId: string;
  label: string;
  mime: string;
  byteSize: number;
  /** The source version the file was uploaded as, when it was uploaded as a source. */
  sourceVersionId: string | null;
  createdAt: Date;
}

/** Files of this product that can be the file buyers receive, newest first. */
export async function listDeliverableFiles(ctx: Ctx, productId: string): Promise<DeliverableFile[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select({ assetId: assets.id, label: assets.label, mime: assets.mime, byteSize: assets.byteSize, sourceVersionId: assets.sourceVersionId, createdAt: assets.createdAt })
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.productId, productId), eq(assets.kind, 'source_file')))
      .orderBy(desc(assets.createdAt), asc(assets.id)),
  );
}

/**
 * Choose the file buyers receive after paying (REQUIREMENTS O4, N5). It must be a file uploaded to
 * this product as a source (a `source_file` asset of this product in this workspace); it stays
 * private and is only handed out through a buyer's download link.
 */
export async function setProductDeliverable(ctx: Ctx, productId: string, assetId: string): Promise<Product> {
  requireRole(ctx, 'owner');
  const id = z.string().trim().min(1, 'Choose the file buyers receive.').max(64).parse(assetId);
  const product = await requireProduct(ctx, productId);
  const asset = await getAsset(ctx, id);
  if (!asset || asset.workspaceId !== ctx.workspaceId) throw new NotFoundError('File');
  if (asset.kind !== 'source_file' || asset.productId !== product.id) {
    throw new ValidationError('Choose a file uploaded to this product as a source.', { fieldErrors: { assetId: ['Choose a file of this product.'] } });
  }
  if (product.deliverableAssetId === asset.id) return product;
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(products)
      .set({ deliverableAssetId: asset.id, updatedAt: ctx.now() })
      .where(and(eq(products.id, product.id), eq(products.workspaceId, ctx.workspaceId)))
      .returning();
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'product.deliverable_set',
      subjectType: 'product',
      subjectId: product.id,
      productId: product.id,
      summary: `Buyers of "${product.name}" now receive the file "${asset.label || 'untitled'}".`,
      detail: { assetId: asset.id, previousAssetId: product.deliverableAssetId },
    });
    return row!;
  });
}

/** Internal: record the product's stored health. Caller holds the transaction. */
export async function setProductHealth(ctx: Ctx, productId: string, health: ProductHealth, opts: { refreshedOk?: boolean } = {}): Promise<void> {
  await ctx.db((tx) =>
    tx
      .update(products)
      .set({
        health,
        updatedAt: ctx.now(),
        lastRefreshAt: ctx.now(),
        ...(opts.refreshedOk ? { lastRefreshOkAt: ctx.now() } : {}),
      })
      .where(and(eq(products.id, productId), eq(products.workspaceId, ctx.workspaceId))),
  );
}
