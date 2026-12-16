'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { parseMoney } from '@/lib/money';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  addAlternative,
  approveReleasedOffer,
  buildSample,
  dismissTheme,
  groupRequests,
  importRequests,
  markSoftwareRoute,
  proposeConcept,
  recordDemandSignal,
  releaseOffer,
  updateConcept,
  type GroupResult,
  type ImportRequestsResult,
} from '@/server/creation';

const PATH = '/app/ideas';
const MAX_CSV_BYTES = 1024 * 1024;
const id = z.string().min(1).max(64);
const checked = z.literal('on').optional().transform((v) => v === 'on');

const importSchema = z.object({
  pasted: z.string().max(400_000).optional(),
  kind: z.enum(['comment', 'support', 'survey', 'interview'], { error: 'Choose what kind of requests these are.' }),
  sourceLabel: z.string().max(120).optional(),
  permitted: checked,
  keepOriginals: checked,
  csv: z.instanceof(File).optional(),
});

export type ImportSummary = Pick<ImportRequestsResult, 'imported' | 'duplicates' | 'notPermitted' | 'removed'> & { grouping: GroupResult | null };

/** Paste or upload requests. Names and contact details are removed before storage. */
export async function importRequestsAction(_previous: ActionResult<ImportSummary> | null, formData: FormData): Promise<ActionResult<ImportSummary>> {
  return runAction(async () => {
    const input = parseForm(importSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, input.keepOriginals ? 'owner' : 'editor');
    let csv: string | undefined;
    // An empty file input still arrives as a nameless, empty file in some browsers.
    if (input.csv && input.csv.size > 0) {
      if (input.csv.size > MAX_CSV_BYTES) throw new ValidationError('The CSV file is too large; the limit is 1 MB.', { fieldErrors: { csv: ['The limit is 1 MB.'] } });
      if (!/\.(csv|txt)$/i.test(input.csv.name)) throw new ValidationError('Choose a .csv file.', { fieldErrors: { csv: ['Choose a .csv file.'] } });
      csv = new TextDecoder('utf-8', { fatal: false }).decode(await input.csv.arrayBuffer());
    }
    if (!input.pasted?.trim() && !csv) {
      throw new ValidationError('Paste at least one request or choose a CSV file.', { fieldErrors: { pasted: ['Paste at least one request.'] } });
    }
    const result = await importRequests(ctx, {
      pasted: input.pasted,
      csv,
      defaults: { kind: input.kind, sourceLabel: input.sourceLabel ?? '', permitted: input.permitted },
      keepOriginals: input.keepOriginals,
    });
    revalidatePath(PATH);
    return { imported: result.imported, duplicates: result.duplicates, notPermitted: result.notPermitted, removed: result.removed, grouping: result.grouping };
  });
}

export async function groupRequestsAction(): Promise<ActionResult<GroupResult>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await groupRequests(ctx);
    revalidatePath(PATH);
    return result;
  });
}

const proposeSchema = z.object({ route: z.enum(['worksheet', 'software']).default('worksheet') });

export async function proposeConceptAction(themeId: string, _previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(proposeSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const concept = await proposeConcept(ctx, { themeId: id.parse(themeId), route: input.route });
    revalidatePath(PATH);
    return { id: concept.id };
  });
}

export async function dismissThemeAction(themeId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const theme = await dismissTheme(ctx, id.parse(themeId));
    revalidatePath(PATH);
    return { id: theme.id };
  });
}

const alternativeSchema = z.object({
  name: z.string({ error: 'Name the alternative.' }).max(120),
  note: z.string().max(400).optional(),
  url: z.string().max(500).optional(),
});

/** Public alternatives are entered by a person, never proposed by the model. */
export async function addAlternativeAction(conceptId: string, _previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(alternativeSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    await addAlternative(ctx, id.parse(conceptId), { name: input.name, note: input.note ?? '', ...(input.url ? { url: input.url } : {}) });
    revalidatePath(PATH);
    return null;
  });
}

const cardSchema = z.object({
  problem: z.string().max(800).optional(),
  missingFeature: z.string().max(600).optional(),
  sampleQuestion: z.string().max(400).optional(),
  plannedSample: z.string().max(600).optional(),
  decisionRule: z.string().max(600).optional(),
});

export async function updateConceptAction(conceptId: string, _previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(cardSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    await updateConcept(ctx, id.parse(conceptId), input);
    revalidatePath(PATH);
    return null;
  });
}

export async function buildSampleAction(conceptId: string, rebuild: boolean): Promise<ActionResult<{ slug: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const built = await buildSample(ctx, id.parse(conceptId), { rebuild: rebuild === true });
    revalidatePath(PATH);
    return { slug: built.slug };
  });
}

export async function markSoftwareAction(conceptId: string): Promise<ActionResult<null>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    await markSoftwareRoute(ctx, id.parse(conceptId));
    revalidatePath(PATH);
    return null;
  });
}

const noteSchema = z.object({
  kind: z.enum(['interview', 'stopped_halfway'], { error: 'Choose the kind of note.' }),
  note: z.string({ error: 'Write down what you learned.' }).max(1000, 'Keep the note under 1,000 characters.'),
});

/** An interview note (names and contact details are removed before it is stored). */
export async function addNoteAction(productId: string, _previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(noteSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    await recordDemandSignal(ctx, { productId: id.parse(productId), kind: input.kind, note: input.note });
    revalidatePath(PATH);
    return null;
  });
}

const releaseSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  price: z.string({ error: 'Enter a price.' }),
  deliveryTerms: z.string({ error: 'Describe how the buyer receives the product.' }).max(600),
  previewNote: z.string().max(400).optional(),
  includes: z.string().max(400).optional(),
  termsReviewed: checked,
  deliveryReviewed: checked,
});

/** The owner releases the concept as an offer (REQUIREMENTS N5). */
export async function releaseOfferAction(conceptId: string, _previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(releaseSchema, formData);
    const priceMinor = parseMoney(input.price, input.currency);
    if (priceMinor === null || priceMinor <= 0) {
      throw new ValidationError('Enter the price as an amount, for example 9.00.', { fieldErrors: { price: ['Enter the price as an amount, for example 9.00.'] } });
    }
    if (!input.termsReviewed || !input.deliveryReviewed) {
      const fieldErrors: Record<string, string[]> = {};
      if (!input.termsReviewed) fieldErrors.termsReviewed = ['Review the terms first.'];
      if (!input.deliveryReviewed) fieldErrors.deliveryReviewed = ['Review the delivery first.'];
      throw new ValidationError('No checkout until terms and delivery are reviewed.', { fieldErrors });
    }
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await releaseOffer(ctx, id.parse(conceptId), {
      priceMinor,
      currency: input.currency,
      deliveryTerms: input.deliveryTerms,
      previewNote: input.previewNote ?? '',
      includes: input.includes ?? '',
      termsReviewed: true,
      deliveryReviewed: true,
    });
    revalidatePath(PATH);
    revalidatePath('/app/products');
    return null;
  });
}

export async function approveOfferAction(conceptId: string): Promise<ActionResult<null>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await approveReleasedOffer(ctx, id.parse(conceptId));
    revalidatePath(PATH);
    revalidatePath('/app/products');
    revalidatePath('/app', 'layout');
    return null;
  });
}
