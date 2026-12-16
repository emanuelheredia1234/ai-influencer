'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  approvePublication,
  cancelScheduledPublication,
  checkPublicationNow,
  createPublication,
  draftReply,
  editPublication,
  importMetricsNow,
  markExportVerified,
  parseLocalDateTime,
  releasePublication,
  resolveUnclearPublication,
  setReplyStatus,
} from '@/server/distribution';

const publicationId = z.string().regex(/^pub_[a-z2-7]{16}$/, 'That is not a publication.');
const replyId = z.string().regex(/^rep_[a-z2-7]{16}$/, 'That is not a reply draft.');

function refresh(id?: string): void {
  revalidatePath('/app/publish');
  if (id) revalidatePath(`/app/publish/${id}`);
  revalidatePath('/app', 'layout');
}

function scheduledFrom(value: string | undefined, timeZone: string): Date | null {
  if (!value) return null;
  const at = parseLocalDateTime(value, timeZone);
  if (!at) throw new ValidationError('Enter a date and time.', { fieldErrors: { scheduledAt: ['Enter a date and time.'] } });
  return at;
}

const createSchema = z.object({
  creativeId: z.string({ error: 'Choose a video.' }).min(1, 'Choose a video.'),
  channel: z.enum(['tiktok', 'instagram', 'youtube', 'owned_web', 'email'], { error: 'Choose a channel.' }),
  connectedAccountId: z.string().optional(),
  mode: z.enum(['export', 'direct', 'scheduled'], { error: 'Choose how it is released.' }),
  placementCode: z.string({ error: 'Enter a placement code such as P1.' }),
  title: z.string({ error: 'Enter a title.' }),
  postText: z.string().optional(),
  scheduledAt: z.string().optional(),
  destinationUrl: z.string().optional(),
});

/** Prepare a publication and ask the owner to approve it. Editors and owners. */
export async function createPublicationAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  const result = await runAction(async () => {
    const input = parseForm(createSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { publication } = await createPublication(ctx, {
      creativeId: input.creativeId,
      channel: input.channel,
      connectedAccountId: input.connectedAccountId || null,
      mode: input.mode,
      placementCode: input.placementCode,
      title: input.title,
      postText: input.postText ?? '',
      scheduledAt: scheduledFrom(input.scheduledAt, ctx.workspace.settings.timezone),
      destinationUrl: input.destinationUrl || null,
    });
    refresh(publication.id);
    return { id: publication.id };
  });
  if (result.ok) redirect(`/app/publish/${result.data.id}`);
  return result;
}

/** Approve the exact version on screen. Owner only. */
export async function approvePublicationAction(id: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const pub = await approvePublication(ctx, publicationId.parse(id));
    refresh(id);
    return { status: pub.status };
  });
}

/** Release an approved publication: export now, or queue the Upload-Post send. */
export async function releasePublicationAction(id: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const pub = await releasePublication(ctx, publicationId.parse(id));
    refresh(id);
    return { status: pub.status };
  });
}

export async function cancelScheduleAction(id: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { publication } = await cancelScheduledPublication(ctx, publicationId.parse(id));
    refresh(id);
    return { status: publication.status };
  });
}

export async function checkNowAction(id: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const pub = await checkPublicationNow(ctx, publicationId.parse(id));
    refresh(id);
    return { status: pub.status };
  });
}

const verifySchema = z.object({ id: publicationId, postUrl: z.string({ error: 'Paste the post link.' }), note: z.string().max(300).optional() });

/** Record the live post's link: exported → verified. */
export async function markVerifiedAction(_previous: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(verifySchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const pub = await markExportVerified(ctx, input.id, { postUrl: input.postUrl, note: input.note });
    refresh(input.id);
    return { status: pub.status };
  });
}

const unclearSchema = z.object({
  id: publicationId,
  outcome: z.enum(['posted', 'not_posted'], { error: 'Say what you found on the account.' }),
  postUrl: z.string().optional(),
  note: z.string().max(300).optional(),
});

/** A person checked the account after an unclear outcome. Owner only. */
export async function resolveUnclearAction(_previous: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(unclearSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const pub = await resolveUnclearPublication(ctx, input.id, { outcome: input.outcome, postUrl: input.postUrl ?? null, note: input.note ?? null });
    refresh(input.id);
    return { status: pub.status };
  });
}

const editSchema = z.object({
  id: publicationId,
  title: z.string({ error: 'Enter a title.' }),
  postText: z.string().optional(),
  scheduledAt: z.string().optional(),
});

/** Edit text or time. Any change expires the approval and asks for a fresh one. */
export async function editPublicationAction(_previous: ActionResult<{ changed: boolean }> | null, formData: FormData): Promise<ActionResult<{ changed: boolean }>> {
  return runAction(async () => {
    const input = parseForm(editSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const { changed } = await editPublication(ctx, input.id, {
      title: input.title,
      postText: input.postText ?? '',
      ...(input.scheduledAt !== undefined ? { scheduledAt: scheduledFrom(input.scheduledAt, ctx.workspace.settings.timezone) } : {}),
    });
    refresh(input.id);
    return { changed };
  });
}

const replySchema = z.object({ id: publicationId, comment: z.string({ error: 'Paste the comment.' }).max(2000) });

/** Draft a reply to a viewer comment. It is never posted by the studio. */
export async function draftReplyAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(replySchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const reply = await draftReply(ctx, { publicationId: input.id, comment: input.comment });
    refresh(input.id);
    return { id: reply.id };
  });
}

export async function setReplyStatusAction(publication: string, id: string, status: 'used' | 'discarded'): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const reply = await setReplyStatus(ctx, replyId.parse(id), z.enum(['used', 'discarded']).parse(status));
    refresh(publicationId.parse(publication));
    return { status: reply.status };
  });
}

/** Queue a fresh read of platform views for every live post. */
export async function refreshMetricsAction(): Promise<ActionResult<{ queued: number }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await importMetricsNow(ctx);
    refresh();
    return result;
  });
}
