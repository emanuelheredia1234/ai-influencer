/**
 * Conflicts and price suppression (REQUIREMENTS E3, F2, Q3). When the file says $12 and the
 * checkout says $15, a conflict records both values with their locators, price copy is
 * suppressed on the live offer, the drafts that state the price are held (and nothing else),
 * and the owner's queue shows "Price mismatch". Only the owner resolves it.
 */
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conflicts, offerVersions, products, sources, sourceVersions } from '@/db/schema';
import type { ConflictValue, FieldEvidence } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney, isMinorAmount } from '@/lib/money';
import {
  actorLabel,
  expireApprovals,
  holdDependents,
  listDependents,
  logActivity,
  releaseHolds,
  requireRole,
  resolveAttention,
  upsertAttention,
  type Ctx,
} from '@/server/core';
import { notifyPriceConflict, type OfferChange } from './changes';
import { settlePriceClaims, suspendPriceClaims } from './claims';
import { reviseOffer } from './offers';
import { importTextSource, lockProduct, type ImportResult } from './sources';
import { countWords, describeLocator, parsePriceValue, priceLabel, priceValue, type Conflict, type OfferVersion } from './types';

export function priceAttentionKey(productId: string): string {
  return `price_mismatch:${productId}`;
}

export async function openConflicts(ctx: Ctx, productId: string): Promise<Conflict[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, productId), eq(conflicts.status, 'open')))
      .orderBy(asc(conflicts.createdAt), asc(conflicts.id)),
  );
}

export async function listConflicts(ctx: Ctx, productId: string): Promise<Conflict[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, productId)))
      .orderBy(desc(conflicts.createdAt), desc(conflicts.id)),
  );
}

export async function getConflict(ctx: Ctx, conflictId: string): Promise<Conflict | null> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.id, conflictId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

async function liveOffers(ctx: Ctx, productId: string): Promise<OfferVersion[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, productId), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(desc(offerVersions.versionNo)),
  );
}

/** The price the checkout shows: the first price detected on the newest checkout source version. */
async function checkoutPrice(ctx: Ctx, productId: string) {
  const rows = await ctx.db((tx) =>
    tx
      .select({ source: sources, version: sourceVersions })
      .from(sources)
      .innerJoin(sourceVersions, eq(sourceVersions.id, sources.currentVersionId))
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, productId), eq(sources.role, 'checkout')))
      .orderBy(desc(sourceVersions.fetchedAt), desc(sourceVersions.createdAt)),
  );
  for (const row of rows) {
    const price = row.version.detectedPrices.find((p) => p.confidence === 'high') ?? row.version.detectedPrices[0];
    if (price) return { ...price, source: row.source, version: row.version };
  }
  return null;
}

export interface PriceComparison {
  status: 'match' | 'mismatch' | 'incomplete';
  conflict: Conflict | null;
  heldCount: number;
}

/**
 * Compare the offer's price (from the file) with the checkout price. A mismatch opens a
 * conflict, suppresses price copy on every live offer version and holds the dependents of
 * their `price` field. Idempotent: the same mismatch again changes nothing. Re-entrant.
 */
export async function comparePrices(ctx: Ctx, productId: string): Promise<PriceComparison> {
  return ctx.db(async (tx) => {
    // One comparison per product at a time: without it, two overlapping callers (an import, a
    // refresh, an extraction) could each open a conflict.
    await lockProduct(tx, productId);
    const offers = await liveOffers(ctx, productId);
    const offer = offers.find((o) => o.status === 'approved') ?? offers[0];
    const checkout = await checkoutPrice(ctx, productId);
    if (!offer || offer.priceMinor === null || !checkout) return { status: 'incomplete', conflict: null, heldCount: 0 };
    if (offer.priceMinor === checkout.amountMinor && offer.currency === checkout.currency) {
      return { status: 'match', conflict: null, heldCount: 0 };
    }

    const fileEvidence = offer.fieldEvidence.price;
    const values: ConflictValue[] = [
      {
        label: 'File',
        value: priceValue(offer.priceMinor, offer.currency),
        ...(fileEvidence ? { sourceVersionId: fileEvidence.sourceVersionId, locator: fileEvidence.locator, excerpt: fileEvidence.excerpt } : {}),
      },
      {
        label: checkout.source.kind === 'url' ? 'Checkout page' : 'Checkout (entered by the owner)',
        value: priceValue(checkout.amountMinor, checkout.currency),
        sourceVersionId: checkout.version.id,
        locator: checkout.locator,
        excerpt: checkout.excerpt,
      },
    ];

    const [existing] = await tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, productId), eq(conflicts.field, 'price'), eq(conflicts.status, 'open')))
      .limit(1)
      .for('update');
    const sameValues = existing && JSON.stringify(existing.values.map((v) => v.value)) === JSON.stringify(values.map((v) => v.value));
    if (existing && sameValues) return { status: 'mismatch', conflict: existing, heldCount: 0 };

    const kind = offer.currency === checkout.currency ? 'price_mismatch' : 'currency_mismatch';
    let conflict: Conflict;
    if (existing) {
      [conflict] = (await tx.update(conflicts).set({ values, kind, offerVersionId: offer.id }).where(eq(conflicts.id, existing.id)).returning()) as [Conflict];
    } else {
      [conflict] = (await tx
        .insert(conflicts)
        .values({
          id: newId('conflict'),
          workspaceId: ctx.workspaceId,
          productId,
          offerVersionId: offer.id,
          kind,
          field: 'price',
          values,
          status: 'open',
          createdAt: ctx.now(),
        })
        .returning()) as [Conflict];
    }

    const oldLabel = priceLabel(offer.priceMinor, offer.currency);
    const newLabel = priceLabel(checkout.amountMinor, checkout.currency);
    const reason = `Price mismatch: the offer says ${oldLabel}, the checkout says ${newLabel}. Price copy is suppressed until the owner resolves it.`;
    const heldKeys = new Set<string>();
    for (const live of offers) {
      await tx
        .update(offerVersions)
        .set({ priceCopySuppressed: true })
        .where(and(eq(offerVersions.id, live.id), eq(offerVersions.workspaceId, ctx.workspaceId)));
      const held = await holdDependents(
        ctx,
        { type: 'offer_field', id: live.id, key: 'price' },
        {
          reasonCode: 'price_mismatch',
          reason,
          detail: { oldValue: values[0]!.value, newValue: values[1]!.value, oldLabel, newLabel, conflictId: conflict.id },
          causedByType: 'conflict',
          causedById: conflict.id,
          workflow: 'product_research',
        },
      );
      for (const h of held) heldKeys.add(`${h.subjectType}:${h.subjectId}`);
    }
    // Price statements in the claim register are price copy too (E3).
    for (const key of await suspendPriceClaims(ctx, productId, {
      conflictId: conflict.id,
      reason,
      detail: { oldValue: values[0]!.value, newValue: values[1]!.value, oldLabel, newLabel },
    })) {
      heldKeys.add(key);
    }
    // Other domains act on the holds at once, in this transaction (creative withdraws the
    // public video of every render whose script is now held).
    await notifyPriceConflict(ctx, { productId, conflictId: conflict.id, reason, held: [...heldKeys] });

    const [product] = await tx.select({ name: products.name }).from(products).where(eq(products.id, productId)).limit(1);
    const drafts = countWords(heldKeys.size, 'draft', 'drafts');
    const verb = heldKeys.size === 1 ? 'mentions' : 'mention';
    await upsertAttention(ctx, {
      kind: 'held',
      code: 'price_mismatch',
      title: 'Price mismatch',
      body: `The ${offer.status === 'approved' ? 'approved' : 'draft'} ${product?.name ?? 'product'} offer is ${oldLabel}. The new checkout preview says ${newLabel}. ${drafts} ${verb} the old price.`,
      actionLabel: 'Review evidence',
      actionHref: `/app/products/${productId}?tab=conflicts`,
      dedupeKey: priceAttentionKey(productId),
      subjectType: 'conflict',
      subjectId: conflict.id,
      productId,
    });
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'conflict.opened',
      subjectType: 'conflict',
      subjectId: conflict.id,
      productId,
      summary: `${reason} ${drafts} held.`,
      detail: {
        values: values.map((v) => ({ label: v.label, value: v.value, locator: v.locator ? describeLocator(v.locator) : null })),
        held: [...heldKeys],
      },
    });
    return { status: 'mismatch', conflict, heldCount: heldKeys.size };
  });
}

const checkoutPriceSchema = z.object({
  priceMinor: z.number().int().refine(isMinorAmount, 'Enter the checkout price as a whole amount in cents.'),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code, for example USD.').transform((c) => c.toUpperCase()),
  sourceNote: z.string().trim().max(500).default(''),
});

/**
 * Record the price the checkout shows, as entered by the owner (when there is no checkout page
 * to import). Stored as a checkout source with a dated version, then compared with the offer.
 */
export async function setCheckoutPrice(
  ctx: Ctx,
  productId: string,
  input: { priceMinor: number; currency: string; sourceNote?: string },
): Promise<ImportResult & { comparison: PriceComparison }> {
  requireRole(ctx, 'owner');
  const data = checkoutPriceSchema.parse(input);
  const text = `Checkout price: ${formatMoney(data.priceMinor, data.currency)} ${data.currency}${data.sourceNote ? `\n\nNote: ${data.sourceNote}` : ''}`;
  return ctx.db(async () => {
    const result = await importTextSource(ctx, productId, { label: 'Checkout price (entered by the owner)', text, role: 'checkout' });
    const comparison = await comparePrices(ctx, productId);
    return { ...result, comparison };
  });
}

export interface ConflictResolution {
  conflict: Conflict;
  offer: OfferVersion;
  change: OfferChange;
  /** Dependents whose approvals expired (they need a fresh approval). */
  expired: { dependentType: string; dependentId: string }[];
}

/**
 * The owner chooses the price (REQUIREMENTS E3, F2). A new offer version carries it (the old
 * one is superseded) and needs a fresh approval; approvals of every draft that stated the price
 * expire; drafts whose price changed stay held until they are regenerated; the queue item is
 * resolved.
 *
 * `chosenValue` is one of the conflict's values ("1500 USD"), or an amount in the same form.
 */
export async function resolveConflict(ctx: Ctx, conflictId: string, input: { chosenValue: string; note?: string }): Promise<ConflictResolution> {
  requireRole(ctx, 'owner');
  const chosenRaw = z.string().trim().min(1, 'Choose the correct value.').max(40).parse(input.chosenValue);
  const note = z.string().trim().max(500).optional().parse(input.note);
  return ctx.db(async (tx) => {
    const [conflict] = await tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.id, conflictId)))
      .limit(1)
      .for('update');
    if (!conflict) throw new NotFoundError('Conflict');
    if (conflict.status !== 'open') throw new ValidationError('This conflict was already resolved.');
    if (conflict.field !== 'price') throw new ValidationError('Only price conflicts can be resolved here.');

    const picked = conflict.values.find((v) => v.value === chosenRaw);
    const parsed = parsePriceValue(picked?.value ?? chosenRaw);
    if (!parsed) throw new ValidationError('Choose one of the two prices, or enter an amount like "1500 USD".', { fieldErrors: { chosenValue: ['Choose a value.'] } });

    const offers = await liveOffers(ctx, conflict.productId);
    const base = offers.find((o) => o.status === 'approved') ?? offers[0];
    if (!base) throw new ValidationError('There is no offer to correct yet.');

    // Everything that stated the price needs a fresh approval, whichever value wins.
    const priceDependents = new Map<string, { dependentType: string; dependentId: string }>();
    for (const live of offers) {
      for (const d of await listDependents(ctx, { type: 'offer_field', id: live.id, key: 'price' })) {
        priceDependents.set(`${d.dependentType}:${d.dependentId}`, d);
      }
    }

    const evidence: FieldEvidence | undefined =
      picked?.sourceVersionId && picked.locator
        ? { sourceVersionId: picked.sourceVersionId, locator: picked.locator, excerpt: picked.excerpt ?? picked.value }
        : undefined;
    const fieldEvidence = { ...base.fieldEvidence };
    if (evidence) fieldEvidence.price = evidence;
    else delete fieldEvidence.price;

    const oldLabel = base.priceMinor === null ? 'unknown' : priceLabel(base.priceMinor, base.currency);
    const newLabel = priceLabel(parsed.minor, parsed.currency);
    const otherOpen = await tx
      .select({ id: conflicts.id })
      .from(conflicts)
      .where(
        and(
          eq(conflicts.workspaceId, ctx.workspaceId),
          eq(conflicts.productId, conflict.productId),
          eq(conflicts.field, 'price'),
          eq(conflicts.status, 'open'),
          sql`${conflicts.id} <> ${conflict.id}`,
        ),
      );
    const reason =
      base.priceMinor === parsed.minor && base.currency === parsed.currency
        ? `The owner confirmed the price ${newLabel}. Approve again before release.`
        : `The owner corrected the price from ${oldLabel} to ${newLabel}. Regenerate this draft with the new price.`;
    const { offer, change } = await reviseOffer(
      ctx,
      base,
      { priceMinor: parsed.minor, currency: parsed.currency, fieldEvidence },
      { reason, detail: { conflictId: conflict.id, oldValue: base.priceMinor === null ? null : priceValue(base.priceMinor, base.currency), newValue: priceValue(parsed.minor, parsed.currency) }, priceCopySuppressed: otherOpen.length > 0 },
    );

    const expired: { dependentType: string; dependentId: string }[] = [];
    for (const d of priceDependents.values()) {
      const gone = await expireApprovals(ctx, d.dependentType, d.dependentId, reason, { workflow: 'product_research' });
      if (gone.length > 0) expired.push(d);
    }
    // Price statements naming another amount go stale; the rest are usable again.
    await settlePriceClaims(ctx, conflict.productId, { priceMinor: parsed.minor, currency: parsed.currency, label: newLabel, offerVersionId: offer.id });
    // The drafts whose price changed are now held as `offer_changed`; lift the mismatch holds.
    await releaseHolds(ctx, { causedByType: 'conflict', causedById: conflict.id }, `Price conflict resolved: ${newLabel}.`, { workflow: 'product_research' });

    const [resolved] = await tx
      .update(conflicts)
      .set({ status: 'resolved', resolution: { chosenValue: priceValue(parsed.minor, parsed.currency), ...(note ? { note } : {}) }, resolvedBy: actorLabel(ctx), resolvedAt: ctx.now() })
      .where(eq(conflicts.id, conflict.id))
      .returning();
    if (otherOpen.length === 0) await resolveAttention(ctx, priceAttentionKey(conflict.productId));
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'conflict.resolved',
      subjectType: 'conflict',
      subjectId: conflict.id,
      productId: conflict.productId,
      summary: `Price conflict resolved: ${newLabel} (was ${oldLabel}). Offer version ${offer.versionNo} needs approval.`,
      detail: { chosenValue: priceValue(parsed.minor, parsed.currency), offerVersionId: offer.id, regenerate: change.dependents.length, approvalsExpired: expired.length },
    });
    return { conflict: resolved!, offer, change, expired };
  });
}
