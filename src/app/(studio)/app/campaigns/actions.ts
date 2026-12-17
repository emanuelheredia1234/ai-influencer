'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { parseMoney } from '@/lib/money';
import { ValidationError } from '@/lib/errors';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { startCampaignPreview } from '@/server/operations';
import {
  approveRender,
  approveScript,
  buildExport,
  cancelRender,
  createCreative,
  editScript,
  getScriptRevision,
  rejectRender,
  rejectScript,
  requestDraft,
  requestRender,
  runQualityCheck,
  setCampaignStatus,
  setChecklistItem,
  replaceShotWithNameCard,
} from '@/server/creative';

const id = z.string().trim().min(1).max(64);
const campaignPath = (campaignId: string) => `/app/campaigns/${campaignId}`;

/* ───────────── new campaign ───────────── */

const createSchema = z.object({
  productId: id,
  offerVersionId: z.string({ error: 'Choose the offer version.' }).trim().min(1, 'Choose the offer version.').max(64),
  presenter: z.string({ error: 'Choose a presenter.' }).trim().min(1, 'Choose a presenter.').max(80),
  primaryOutcome: z.enum(['sales', 'subscriptions', 'leads', 'traffic', 'awareness'], { error: 'Choose the primary goal.' }),
  budgetCap: z
    .string()
    .optional()
    .transform((text, ctx) => {
      if (!text) return null;
      const minor = parseMoney(text, 'USD');
      if (minor === null || minor < 0) {
        ctx.issues.push({ code: 'custom', message: 'Enter the limit as an amount, for example 30.00.', input: text });
        return z.NEVER;
      }
      return minor;
    }),
  name: z.string().trim().max(120).optional(),
});

/**
 * "Build campaign preview" (REQUIREMENTS S4, W1): hands the setup to the operations
 * coordinator, which researches the offer, plans, creates the campaign with a product tour and
 * a worked example, drafts both and writes the distribution and measurement plans, as queued
 * steps. Preview only: nothing is published, no price changes and no render is paid for.
 */
export async function buildCampaignPreviewAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(createSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    if (input.presenter.startsWith('template:')) {
      const template = input.presenter.slice('template:'.length);
      if (template !== 'organizer' && template !== 'explainer' && template !== 'skeptic') {
        throw new ValidationError('Choose a presenter.', { fieldErrors: { presenter: ['Choose a presenter.'] } });
      }
    }
    const run = await startCampaignPreview(ctx, {
      productId: input.productId,
      offerVersionId: input.offerVersionId,
      presenterChoice: input.presenter,
      primaryOutcome: input.primaryOutcome,
      budgetCapMinor: input.budgetCap,
      name: input.name || null,
    });
    revalidatePath('/app/campaigns');
    revalidatePath('/app', 'layout');
    redirect(`/app/preview/${run.id}`);
  });
}

/* ───────────── campaign and creatives ───────────── */

export async function addCreativeAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({ campaignId: id, angle: z.enum(['product_tour', 'worked_example', 'objection', 'custom'], { error: 'Choose an approach.' }) }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const creative = await createCreative(ctx, input);
    await requestDraft(ctx, creative.id);
    revalidatePath(campaignPath(input.campaignId));
    return { id: creative.id };
  });
}

export async function setCampaignStatusAction(campaignId: string, status: 'active' | 'paused' | 'completed' | 'archived'): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const row = await setCampaignStatus(ctx, id.parse(campaignId), z.enum(['active', 'paused', 'completed', 'archived']).parse(status));
    revalidatePath(campaignPath(row.id));
    revalidatePath('/app/campaigns');
    return { status: row.status };
  });
}

/* ───────────── scripts ───────────── */

const creativeForm = z.object({ campaignId: id, creativeId: id });

export async function requestDraftAction(_previous: ActionResult<{ queued: boolean }> | null, formData: FormData): Promise<ActionResult<{ queued: boolean }>> {
  return runAction(async () => {
    const input = parseForm(creativeForm, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { created } = await requestDraft(ctx, input.creativeId);
    revalidatePath(campaignPath(input.campaignId));
    return { queued: created };
  });
}

const revisionForm = z.object({ campaignId: id, revisionId: id, note: z.string().trim().max(500).optional() });

export async function approveScriptAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(revisionForm, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const rev = await approveScript(ctx, input.revisionId, input.note);
    revalidatePath(campaignPath(input.campaignId));
    revalidatePath('/app', 'layout');
    return { id: rev.id };
  });
}

export async function rejectScriptAction(campaignId: string, revisionId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const rev = await rejectScript(ctx, id.parse(revisionId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    revalidatePath('/app', 'layout');
    return { id: rev.id };
  });
}

/** Save an edit as a new revision: the lines and on-screen notes of each scene, the copy, the CTA and the disclosure. */
export async function editScriptAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      revisionForm.extend({
        captionCopy: z.string().max(2200).optional(),
        ctaText: z.string().max(80).optional(),
        disclosureText: z.string().max(120).optional(),
        changeNote: z.string().trim().max(500).optional(),
      }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const base = await getScriptRevision(ctx, input.revisionId);
    if (!base) throw new ValidationError('That revision no longer exists.');
    const scenes = base.storyboard.map((scene, i) => {
      const line = formData.get(`line_${i}`);
      const onScreen = formData.get(`onScreen_${i}`);
      return {
        ...scene,
        line: typeof line === 'string' ? line.trim().slice(0, 400) : scene.line,
        onScreen: typeof onScreen === 'string' ? onScreen.trim().slice(0, 600) : scene.onScreen,
        // Code decides again whether the line states a price.
        showsPrice: false,
      };
    });
    const rev = await editScript(ctx, base.id, {
      scenes,
      captionCopy: input.captionCopy ?? '',
      ctaText: input.ctaText ?? '',
      disclosureText: input.disclosureText ?? '',
      changeNote: input.changeNote,
    });
    revalidatePath(campaignPath(input.campaignId));
    return { id: rev.id };
  });
}

/**
 * "Use the name card instead": a new revision in which a generated presenter shot becomes the
 * captions-only name card. It needs the owner's approval before it is rendered.
 */
export async function nameCardInsteadAction(campaignId: string, revisionId: string, sceneId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const rev = await replaceShotWithNameCard(ctx, id.parse(revisionId), z.string().trim().min(1).max(100).parse(sceneId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    revalidatePath('/app', 'layout');
    return { id: rev.id };
  });
}

/* ───────────── renders, quality, exports ───────────── */

export async function requestRenderAction(campaignId: string, revisionId: string): Promise<ActionResult<{ id: string; blocked: boolean }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await requestRender(ctx, id.parse(revisionId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    revalidatePath('/app', 'layout');
    return { id: result.render.id, blocked: result.blocked };
  });
}

export async function cancelRenderAction(campaignId: string, renderId: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const render = await cancelRender(ctx, id.parse(renderId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    return { status: render.status };
  });
}

export async function approveRenderAction(campaignId: string, renderId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const render = await approveRender(ctx, id.parse(renderId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    return { id: render.id };
  });
}

export async function rejectRenderAction(campaignId: string, renderId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const render = await rejectRender(ctx, id.parse(renderId));
    revalidatePath(campaignPath(id.parse(campaignId)));
    return { id: render.id };
  });
}

export async function setChecklistItemAction(_previous: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({ campaignId: id, reviewId: id, key: z.string().min(1).max(40), status: z.enum(['pass', 'fail', 'na', 'pending']), note: z.string().max(300).optional() }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const review = await setChecklistItem(ctx, input.reviewId, { key: input.key, status: input.status, note: input.note });
    revalidatePath(campaignPath(input.campaignId));
    return { status: review.status };
  });
}

export async function rerunQualityAction(_previous: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(z.object({ campaignId: id, renderId: id }), formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const review = await runQualityCheck(ctx, input.renderId);
    revalidatePath(campaignPath(input.campaignId));
    return { status: review.status };
  });
}

export async function buildExportAction(_previous: ActionResult<{ jobId: string }> | null, formData: FormData): Promise<ActionResult<{ jobId: string }>> {
  return runAction(async () => {
    const input = parseForm(creativeForm.extend({ rebuild: z.string().optional() }), formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { jobId } = await buildExport(ctx, input.creativeId, { rebuild: input.rebuild === '1' });
    revalidatePath(campaignPath(input.campaignId));
    return { jobId };
  });
}
