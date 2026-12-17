'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { BlockedError, ValidationError, isAppError } from '@/lib/errors';
import { getCtx, parseForm, requireRole, runAction, type ActionResult, type BudgetHold } from '@/server/core';
import {
  approveRealisticLook,
  createPresenterVersion,
  finalizeRealisticLook,
  pickLookFront,
  requestLookCandidates,
  requestLookPortraitSet,
  requestLookTraining,
  requestLookViews,
  requestLookVoiceSample,
  resolveUnknownGeneration,
  startRealisticLook,
  type LookView,
} from '@/server/creative';

const id = z.string().trim().min(1).max(64);
const assetId = z.string().trim().min(1).max(100);
const LOOK_VIEWS = ['side', 'close_up', 'medium', 'medium_wide'] as const;

function pathOf(presenterId: string): string {
  return `/app/presenters/${id.parse(presenterId)}`;
}

function refresh(presenterId: string): void {
  revalidatePath(pathOf(presenterId));
  revalidatePath('/app/presenters');
}

/** A refused reservation is the step's answer: nothing was reserved or sent. */
function stopOnHold(hold: BudgetHold | null): void {
  if (hold) throw new BlockedError(hold.code, `${hold.message} Nothing was reserved or sent.`);
}

/**
 * The guard's findings, under the field that holds the words: the word check names the
 * subject, the model check names the words (found in whichever field holds them).
 */
function withFieldErrors(error: unknown, texts: { appearance: string; styleLine: string }): unknown {
  if (!isAppError(error) || error.detail?.fieldErrors) return error;
  if (error.code === 'presenter_voice_unavailable') {
    return new BlockedError(error.code, error.message, { ...error.detail, fieldErrors: { voiceId: [error.message] } });
  }
  const reasons: Record<'appearance' | 'styleLine', string[]> = { appearance: [], styleLine: [] };
  const add = (field: 'appearance' | 'styleLine', reason: string) => {
    if (!reasons[field].includes(reason)) reasons[field].push(reason);
  };
  const findings = Array.isArray(error.detail?.findings) ? (error.detail.findings as { subject?: unknown; code?: unknown; match?: unknown; reason?: unknown }[]) : [];
  for (const field of ['appearance', 'styleLine'] as const) {
    const mine = findings.filter((f) => f.subject === (field === 'appearance' ? 'appearance' : 'style'));
    // One sentence per kind of problem, naming every phrase that caused it.
    const quoted = (code: string) => [...new Set(mine.filter((f) => f.code === code && typeof f.match === 'string').map((f) => `“${String(f.match).trim().slice(0, 60)}”`))];
    const people = quoted('real_person_reference');
    const minors = quoted('minor_reference');
    for (const f of mine) {
      if (f.code === 'real_person_reference' && people.length) {
        add(field, `${people.join(', ')} ${people.length > 1 ? 'name or imitate' : 'names or imitates'} a real person. Describe an invented person instead: a realistic presenter must not resemble anyone real.`);
      } else if (f.code === 'minor_reference' && minors.length) {
        add(field, `${minors.join(', ')} ${minors.length > 1 ? 'suggest' : 'suggests'} someone under 18. An AI presenter is always an adult.`);
      } else {
        add(field, typeof f.reason === 'string' ? f.reason : error.message);
      }
    }
  }
  const spans = Array.isArray(error.detail?.spans) ? (error.detail.spans as unknown[]).filter((s): s is string => typeof s === 'string') : [];
  for (const span of spans) {
    const words = span.toLowerCase();
    if (texts.appearance.toLowerCase().includes(words)) add('appearance', error.message);
    if (texts.styleLine.toLowerCase().includes(words)) add('styleLine', error.message);
  }
  const fieldErrors = Object.fromEntries(
    (Object.keys(reasons) as ('appearance' | 'styleLine')[]).filter((f) => reasons[f].length > 0).map((f) => [f, [reasons[f].join(' ')]]),
  );
  if (Object.keys(fieldErrors).length === 0) return error;
  return new BlockedError(error.code, `${error.message} Nothing was generated: change the description and save again.`, { ...error.detail, fieldErrors });
}

/* ───────────── step 1: describe ───────────── */

const startForm = z.object({
  presenterId: id,
  versionId: id,
  provider: z.enum(['higgsfield', 'xai', 'simulator'], { error: 'Choose the service that makes the look.' }),
  appearance: z.string({ error: 'Describe the presenter.' }).max(600, 'Keep the appearance under 600 characters.'),
  styleLine: z.string({ error: 'Describe the wardrobe, the set and the light.' }).max(300, 'Keep the style line under 300 characters.'),
  voiceId: z.string().max(64).optional(),
});

/** Start (or restart) the realistic look: the service, the description and the voice. Free. */
export async function startLookAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(startForm, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const voiceId = input.voiceId && input.voiceId !== 'none' ? input.voiceId : null;
    try {
      await startRealisticLook(ctx, input.versionId, { provider: input.provider, appearance: input.appearance, styleLine: input.styleLine, voice: voiceId ? { voiceId } : null });
    } catch (error) {
      throw withFieldErrors(error, { appearance: input.appearance, styleLine: input.styleLine });
    }
    refresh(input.presenterId);
    // The describe form goes away: focus moves to the next step's title (keyboard and screen readers).
    redirect(`${pathOf(input.presenterId)}?focus=faces#faces`);
  });
}

/* ───────────── paid steps (each quoted in its confirmation) ───────────── */

export async function requestCandidatesAction(presenterId: string, versionId: string): Promise<ActionResult<{ queued: number }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await requestLookCandidates(ctx, id.parse(versionId));
    stopOnHold(result.hold);
    refresh(presenterId);
    return { queued: result.generations.length };
  });
}

export async function requestViewsAction(presenterId: string, versionId: string, views: LookView[], again: boolean): Promise<ActionResult<{ queued: number; skipped: string[] }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const wanted = z.array(z.enum(LOOK_VIEWS)).min(1).max(4).parse(views);
    const result = await requestLookViews(ctx, id.parse(versionId), { views: wanted, again: z.boolean().parse(again) });
    stopOnHold(result.hold);
    refresh(presenterId);
    return { queued: result.generations.length, skipped: result.skipped };
  });
}

export async function requestPortraitSetAction(presenterId: string, versionId: string): Promise<ActionResult<{ queued: number }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await requestLookPortraitSet(ctx, id.parse(versionId));
    stopOnHold(result.hold);
    refresh(presenterId);
    return { queued: result.generations.length };
  });
}

/** Called from the training form with the portraits the owner kept. */
export async function requestTrainingAction(presenterId: string, versionId: string, assetIds: string[]): Promise<ActionResult<{ queued: number }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const kept = z.array(assetId).max(100).parse(assetIds);
    const result = await requestLookTraining(ctx, id.parse(versionId), { assetIds: kept });
    stopOnHold(result.hold);
    refresh(presenterId);
    return { queued: result.generations.length };
  });
}

/** The voice sample is spoken at once (text to speech), after its quote is reserved. */
export async function requestVoiceSampleAction(presenterId: string, versionId: string): Promise<ActionResult<{ made: boolean }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await requestLookVoiceSample(ctx, id.parse(versionId), { signal: AbortSignal.timeout(90_000) });
    stopOnHold(result.hold);
    if (result.error) throw new BlockedError('speech_failed', `The voice sample was not made: ${result.error}`);
    refresh(presenterId);
    return { made: true };
  });
}

/* ───────────── free steps ───────────── */

export async function pickFrontAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(z.object({ presenterId: id, versionId: id, assetId: z.string({ error: 'Choose a face.' }).trim().min(1, 'Choose a face.').max(100) }), formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const look = await pickLookFront(ctx, input.versionId, input.assetId);
    refresh(input.presenterId);
    return { id: look.version.id };
  });
}

/** Keep the chosen stills: the identity handle goes into the revision (the approval binds to it). */
export async function finalizeLookAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({ presenterId: id, versionId: id, side: assetId.optional(), close_up: assetId.optional(), medium: assetId.optional(), medium_wide: assetId.optional() }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const look = await finalizeRealisticLook(ctx, input.versionId, {
      ...(input.side ? { side: input.side } : {}),
      keyframes: {
        ...(input.close_up ? { close_up: input.close_up } : {}),
        ...(input.medium ? { medium: input.medium } : {}),
        ...(input.medium_wide ? { medium_wide: input.medium_wide } : {}),
      },
    });
    refresh(input.presenterId);
    return { id: look.version.id };
  });
}

/** Record the likeness attestation (and the voice grant), then approve the character revision. */
export async function approveLookAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({
        presenterId: id,
        versionId: id,
        attestLikeness: z.literal('on', { error: 'Confirm that the face is generated and does not resemble anyone you recognize.' }),
        attestVoice: z.literal('on').optional(),
        note: z.string().trim().max(500).optional(),
      }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    try {
      const version = await approveRealisticLook(ctx, input.versionId, { attestLikeness: true, attestVoice: input.attestVoice === 'on', note: input.note });
      refresh(input.presenterId);
      revalidatePath('/app', 'layout');
      return { id: version.id };
    } catch (error) {
      if (error instanceof ValidationError && /voice/i.test(error.message)) {
        throw new ValidationError(error.message, { fieldErrors: { attestVoice: [error.message] } });
      }
      throw error;
    }
  });
}

/** A new draft revision (it carries the current profile and look) for a new or changed look. Editors may draft. */
export async function draftRevisionAction(presenterId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const version = await createPresenterVersion(ctx, id.parse(presenterId), { changeNote: 'Drafted to make or change the realistic look.' });
    refresh(presenterId);
    return { id: version.id };
  });
}

/* ───────────── unknown outcomes (owner) ───────────── */

export async function resolveGenerationAction(presenterId: string, generationId: string, kind: 'not_created' | 'keep_cost'): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const g = await resolveUnknownGeneration(ctx, id.parse(generationId), { kind: z.enum(['not_created', 'keep_cost']).parse(kind) });
    refresh(presenterId);
    revalidatePath('/app', 'layout');
    return { status: g.status };
  });
}

export async function confirmCreatedAction(_previous: ActionResult<{ status: string }> | null, formData: FormData): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const input = parseForm(
      z.object({
        presenterId: id,
        generationId: id,
        providerRequestId: z
          .string({ error: 'Paste the request id from the provider console.' })
          .trim()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'Use the request id exactly as the provider console shows it.'),
      }),
      formData,
    );
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const g = await resolveUnknownGeneration(ctx, input.generationId, { kind: 'created', providerRequestId: input.providerRequestId });
    refresh(input.presenterId);
    revalidatePath('/app', 'layout');
    return { status: g.status };
  });
}
