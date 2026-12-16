'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import type { LandingContent } from '@/db/types';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  addLandingPageVersion,
  approveLandingPageVersion,
  createLandingPage,
  pageOfVersion,
  publishLandingPageVersion,
  rollbackLandingPage,
} from '@/server/traffic';

const ORDERS: Record<string, LandingContent['order']> = {
  headline_first: ['headline', 'sample', 'contents', 'cta', 'faq'],
  sample_first: ['sample', 'headline', 'contents', 'cta', 'faq'],
  cta_early: ['headline', 'cta', 'sample', 'contents', 'faq'],
};

const lines = (text: string | undefined) =>
  (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const contentFields = {
  label: z.string().trim().max(24).optional(),
  headline: z.string({ error: 'Write a headline.' }).trim().min(1, 'Write a headline.').max(140),
  subhead: z.string().trim().max(300).optional(),
  order: z.enum(['headline_first', 'sample_first', 'cta_early']).default('headline_first'),
  bullets: z.string().max(3000).optional(),
  faq: z.string().max(6000).optional(),
  sampleAssetIds: z.array(z.string().max(64)).max(4).default([]),
  sampleCaption: z.string().trim().max(240).optional(),
  ctaLabel: z.string({ error: 'Write the button text.' }).trim().min(1, 'Write the button text.').max(60),
  showPrice: z.string().optional(),
  deliveryNote: z.string().trim().max(300).optional(),
};

type ContentForm = z.infer<z.ZodObject<typeof contentFields>>;

function toContent(input: ContentForm): LandingContent {
  return {
    headline: input.headline,
    ...(input.subhead ? { subhead: input.subhead } : {}),
    order: ORDERS[input.order]!,
    bullets: lines(input.bullets)
      .slice(0, 12)
      .map((text) => ({ text: text.replace(/^[-•*]\s*/, '').slice(0, 240) })),
    sampleAssetIds: input.sampleAssetIds,
    ...(input.sampleCaption ? { sampleCaption: input.sampleCaption } : {}),
    ctaLabel: input.ctaLabel,
    showPrice: input.showPrice === 'on' || input.showPrice === 'true',
    ...(input.deliveryNote ? { deliveryNote: input.deliveryNote } : {}),
    faq: lines(input.faq)
      .slice(0, 10)
      .map((line) => {
        const [q, ...rest] = line.split('|');
        return { q: (q ?? '').trim().slice(0, 200), a: rest.join('|').trim().slice(0, 600) };
      })
      .filter((item) => item.q && item.a),
  };
}

const createSchema = z.object({
  offerVersionId: z.string({ error: 'Choose the offer version.' }).min(1).max(64),
  slug: z.string().trim().max(48).optional(),
  ...contentFields,
});

/** Create a landing page with a draft first version, then open it. */
export async function createPageAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(createSchema, formData);
    const [productId, offerVersionId] = input.offerVersionId.split(':');
    if (!productId || !offerVersionId) throw new Error('Unexpected offer choice.');
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { page } = await createLandingPage(ctx, { productId, offerVersionId, slug: input.slug ?? null, content: toContent(input), label: input.label });
    revalidatePath('/app/pages');
    redirect(`/app/pages/${page.id}`);
  });
}

const versionSchema = z.object({ landingPageId: z.string().min(1).max(64), ...contentFields });

/** Save an edit as a new draft version. */
export async function addVersionAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(versionSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const version = await addLandingPageVersion(ctx, input.landingPageId, { content: toContent(input), label: input.label });
    revalidatePath(`/app/pages/${input.landingPageId}`);
    return { id: version.id };
  });
}

const id = z.string().min(1).max(64);

/** Publish a version: visitors see it from now on. Owner only. */
export async function publishVersionAction(versionId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const page = await publishLandingPageVersion(ctx, id.parse(versionId));
    revalidatePath(`/app/pages/${page.id}`);
    revalidatePath('/app/pages');
    return { id: page.id };
  });
}

/** Approve a version for public use (for a page test) without publishing it. Owner only. */
export async function approveVersionAction(versionId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const version = await approveLandingPageVersion(ctx, id.parse(versionId));
    const pageId = await pageOfVersion(ctx, version.id);
    if (pageId) revalidatePath(`/app/pages/${pageId}`);
    return { id: version.id };
  });
}

/** Put the previous version back. Owner only. */
export async function rollbackPageAction(landingPageId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const page = await rollbackLandingPage(ctx, id.parse(landingPageId));
    revalidatePath(`/app/pages/${page.id}`);
    revalidatePath('/app/pages');
    return { id: page.id };
  });
}
