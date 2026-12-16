'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  approvePresenterVersion,
  createPresenter,
  createPresenterVersion,
  decideAssignment,
  proposePresenters,
  retirePresenter,
  saveAssignment,
} from '@/server/creative';

const id = z.string().trim().min(1).max(64);
const PATH = '/app/presenters';

export async function createFromTemplateAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({
        template: z.enum(['organizer', 'explainer', 'skeptic', 'custom'], { error: 'Choose a template.' }),
        name: z.string().trim().max(60).optional(),
      }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { presenter } = await createPresenter(
      ctx,
      input.template === 'custom' ? { name: input.name ?? '', archetype: 'custom' } : { template: input.template, ...(input.name ? { name: input.name } : {}) },
    );
    revalidatePath(PATH);
    return { id: presenter.id };
  });
}

const profileForm = z.object({
  presenterId: id,
  appearance: z.string().max(600),
  voiceStyle: z.string().max(600),
  sourceMaterialRule: z.string().max(600),
  continuityCheck: z.string().max(600),
  voiceMode: z.enum(['captions_only', 'licensed_voice']),
  referenceAssetIds: z.string().max(1000).optional(),
  changeNote: z.string().trim().max(300).optional(),
});

/** Save the character profile as a new revision (a draft that needs the owner's approval). */
export async function saveCharacterRevisionAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(profileForm, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const refs = (input.referenceAssetIds ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    const version = await createPresenterVersion(ctx, input.presenterId, {
      appearance: input.appearance,
      voiceStyle: input.voiceStyle,
      sourceMaterialRule: input.sourceMaterialRule,
      continuityCheck: input.continuityCheck,
      voiceMode: input.voiceMode,
      referenceAssetIds: refs,
      changeNote: input.changeNote,
    });
    revalidatePath(PATH);
    return { id: version.id };
  });
}

export async function approveCharacterAction(versionId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const version = await approvePresenterVersion(ctx, id.parse(versionId));
    revalidatePath(PATH);
    return { id: version.id };
  });
}

export async function retirePresenterAction(presenterId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const presenter = await retirePresenter(ctx, id.parse(presenterId));
    revalidatePath(PATH);
    return { id: presenter.id };
  });
}

export interface ProposalSummary {
  count: number;
  requested: number;
  reducedBecause: string | null;
  names: string[];
}

export async function proposePresentersAction(_previous: ActionResult<ProposalSummary> | null, formData: FormData): Promise<ActionResult<ProposalSummary>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({ productId: z.string({ error: 'Choose a product.' }).trim().min(1, 'Choose a product.').max(64), count: z.coerce.number().int() }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await proposePresenters(ctx, input);
    revalidatePath(PATH);
    return { count: result.count, requested: result.requestedCount, reducedBecause: result.reducedBecause, names: result.proposals.map((p) => p.presenter.name) };
  });
}

export async function saveAssignmentAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({
        presenterId: id,
        productId: z.string({ error: 'Choose a product.' }).trim().min(1, 'Choose a product.').max(64),
        audience: z.string().max(400).optional(),
        angle: z.string().max(200).optional(),
        commercialRelationship: z.enum(['seller_owned', 'affiliate', 'sponsored', 'none']),
        allowedChannels: z.array(z.enum(['tiktok', 'instagram', 'youtube', 'owned_web', 'email'])).optional(),
        reviewDays: z.coerce.number().int().min(1).max(365).optional(),
      }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const row = await saveAssignment(ctx, {
      presenterId: input.presenterId,
      productId: input.productId,
      audience: input.audience ?? '',
      angle: input.angle ?? '',
      commercialRelationship: input.commercialRelationship,
      allowedChannels: input.allowedChannels ?? [],
      reviewExpiresAt: input.reviewDays ? new Date(ctx.now().getTime() + input.reviewDays * 86_400_000) : null,
    });
    revalidatePath(PATH);
    return { id: row.id };
  });
}

export async function decideAssignmentAction(assignmentId: string, decision: 'approved' | 'revoked'): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const row = await decideAssignment(ctx, id.parse(assignmentId), z.enum(['approved', 'revoked']).parse(decision));
    revalidatePath(PATH);
    return { id: row.id };
  });
}
