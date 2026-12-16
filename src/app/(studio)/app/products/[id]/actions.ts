'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { parseMoney } from '@/lib/money';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  approveOfferVersion,
  decideClaim,
  grantRights,
  importTextSource,
  importUrlSource,
  requestOfferExtraction,
  requestRefresh,
  resolveConflict,
  revokeRights,
  setCheckoutPrice,
  setProductDeliverable,
} from '@/server/evidence';

const id = z.string().min(1).max(64);

function refresh(productId: string) {
  revalidatePath(`/app/products/${productId}`);
  revalidatePath('/app/products');
  // The owner's queue (held / review items) is drawn by the layout.
  revalidatePath('/app', 'layout');
}

/* ───────────── sources ───────────── */

const urlSchema = z.object({
  productId: id,
  url: z.string({ error: 'Paste the page address.' }).trim().min(1, 'Paste the page address.').max(2000),
  role: z.enum(['page', 'checkout'], { error: 'Say what the page is.' }),
});

export async function addUrlSourceAction(_p: ActionResult<{ created: boolean }> | null, formData: FormData): Promise<ActionResult<{ created: boolean }>> {
  return runAction(async () => {
    const input = parseForm(urlSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await importUrlSource(ctx, input.productId, input.url, { role: input.role });
    refresh(input.productId);
    return { created: result.created };
  });
}

const textSchema = z.object({
  productId: id,
  label: z.string({ error: 'Give the text a short name.' }).trim().min(1, 'Give the text a short name.').max(200),
  text: z.string({ error: 'Paste some text.' }).min(1, 'Paste some text.').max(400_000, 'The text is too long.'),
  role: z.enum(['file', 'supporting']).default('file'),
});

export async function addTextSourceAction(_p: ActionResult<{ created: boolean }> | null, formData: FormData): Promise<ActionResult<{ created: boolean }>> {
  return runAction(async () => {
    const input = parseForm(textSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await importTextSource(ctx, input.productId, { label: input.label, text: input.text, role: input.role });
    refresh(input.productId);
    return { created: result.created };
  });
}

export async function refreshSourcesAction(productId: string): Promise<ActionResult<{ queued: number }>> {
  return runAction(async () => {
    const pid = id.parse(productId);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const jobs = await requestRefresh(ctx, pid);
    refresh(pid);
    return { queued: jobs.length };
  });
}

export async function extractOfferAction(productId: string): Promise<ActionResult<{ jobId: string }>> {
  return runAction(async () => {
    const pid = id.parse(productId);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const jobId = await requestOfferExtraction(ctx, pid);
    refresh(pid);
    return { jobId };
  });
}

/* ───────────── offer and claims ───────────── */

export async function approveOfferAction(productId: string, offerVersionId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const pid = id.parse(productId);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const offer = await approveOfferVersion(ctx, id.parse(offerVersionId));
    refresh(pid);
    return { id: offer.id };
  });
}

const claimSchema = z.object({
  productId: id,
  claimId: id,
  action: z.enum(['approve', 'reject', 'restrict'], { error: 'Choose a decision.' }),
  note: z.string().trim().max(500).optional(),
  rewriteText: z.string().trim().min(3, 'Write at least a few words.').max(300).optional(),
});

export async function decideClaimAction(_p: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(claimSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const claim = await decideClaim(ctx, input.claimId, { action: input.action, note: input.note, rewriteText: input.rewriteText });
    refresh(input.productId);
    return { status: claim.reviewStatus };
  });
}

/* ───────────── conflicts ───────────── */

const resolveSchema = z.object({
  productId: id,
  conflictId: id,
  chosenValue: z.string({ error: 'Choose the correct price.' }).trim().min(1, 'Choose the correct price.').max(40),
  note: z.string().trim().max(500).optional(),
});

export async function resolveConflictAction(_p: ActionResult<{ offerVersionNo: number }> | null, formData: FormData): Promise<ActionResult<{ offerVersionNo: number }>> {
  return runAction(async () => {
    const input = parseForm(resolveSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await resolveConflict(ctx, input.conflictId, { chosenValue: input.chosenValue, note: input.note });
    refresh(input.productId);
    return { offerVersionNo: result.offer.versionNo };
  });
}

const checkoutSchema = z
  .object({
    productId: id,
    currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code, for example USD.').transform((c) => c.toUpperCase()),
    price: z.string({ error: 'Enter the checkout price.' }),
    sourceNote: z.string().trim().max(500).optional(),
  })
  .transform((value, ctx) => {
    const minor = parseMoney(value.price, value.currency);
    if (minor === null || minor < 0) {
      ctx.issues.push({ code: 'custom', message: 'Enter the price as an amount, for example 15.00.', input: value.price, path: ['price'] });
      return z.NEVER;
    }
    return { ...value, priceMinor: minor };
  });

export async function setCheckoutPriceAction(_p: ActionResult<{ mismatch: boolean }> | null, formData: FormData): Promise<ActionResult<{ mismatch: boolean }>> {
  return runAction(async () => {
    const input = parseForm(checkoutSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await setCheckoutPrice(ctx, input.productId, { priceMinor: input.priceMinor, currency: input.currency, sourceNote: input.sourceNote });
    refresh(input.productId);
    return { mismatch: result.comparison.status === 'mismatch' };
  });
}

/* ───────────── the file buyers receive ───────────── */

const deliverableSchema = z.object({
  productId: id,
  assetId: z.string({ error: 'Choose the file buyers receive.' }).min(1, 'Choose the file buyers receive.').max(64),
});

export async function setDeliverableAction(_p: ActionResult<{ assetId: string }> | null, formData: FormData): Promise<ActionResult<{ assetId: string }>> {
  return runAction(async () => {
    const input = parseForm(deliverableSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const product = await setProductDeliverable(ctx, input.productId, input.assetId);
    refresh(input.productId);
    return { assetId: product.deliverableAssetId ?? input.assetId };
  });
}

/* ───────────── rights ───────────── */

const pagesSchema = z.object({
  productId: id,
  pages: z
    .union([z.string(), z.array(z.string())], { error: 'Choose at least one page.' })
    .transform((v) => (Array.isArray(v) ? v : [v]).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  grantor: z.string({ error: 'Say who holds the right.' }).trim().min(1, 'Say who holds the right.').max(200),
  source: z.string({ error: 'Say how the right was obtained.' }).trim().min(1, 'Say how the right was obtained.').max(300),
  allowedUse: z.string({ error: 'Say what use is allowed.' }).trim().min(1, 'Say what use is allowed.').max(500),
});

export async function grantSamplePagesAction(_p: ActionResult<{ samples: number }> | null, formData: FormData): Promise<ActionResult<{ samples: number }>> {
  return runAction(async () => {
    const input = parseForm(pagesSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const { samples } = await grantRights(ctx, { kind: 'sample_pages', productId: input.productId, pages: input.pages, grantor: input.grantor, source: input.source, allowedUse: input.allowedUse });
    refresh(input.productId);
    return { samples: samples.length };
  });
}

const otherRightsSchema = z.object({
  productId: id,
  kind: z.enum(['voice', 'likeness', 'music', 'testimonial'], { error: 'Choose the kind of right.' }),
  grantor: z.string({ error: 'Say who holds the right.' }).trim().min(1, 'Say who holds the right.').max(200),
  source: z.string({ error: 'Say how the right was obtained.' }).trim().min(1, 'Say how the right was obtained.').max(300),
  allowedUse: z.string({ error: 'Say what use is allowed.' }).trim().min(1, 'Say what use is allowed.').max(500),
  expiresOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date.')
    .optional()
    .transform((d) => (d ? new Date(`${d}T23:59:59Z`) : undefined)),
});

export async function grantOtherRightsAction(_p: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(otherRightsSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const { grant } = await grantRights(ctx, {
      kind: input.kind,
      productId: input.productId,
      subjectType: 'product',
      subjectId: input.productId,
      grantor: input.grantor,
      source: input.source,
      allowedUse: input.allowedUse,
      expiresAt: input.expiresOn ?? null,
    });
    refresh(input.productId);
    return { id: grant.id };
  });
}

export async function revokeRightsAction(productId: string, grantId: string): Promise<ActionResult<{ held: number }>> {
  return runAction(async () => {
    const pid = id.parse(productId);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await revokeRights(ctx, id.parse(grantId), 'Revoked by the owner on the product record.');
    refresh(pid);
    return { held: result.heldCount };
  });
}
