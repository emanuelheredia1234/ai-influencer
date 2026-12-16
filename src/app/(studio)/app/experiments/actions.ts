'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { createExperiment, decideExperiment, pauseExperiment, rollbackExperiment, startExperiment } from '@/server/traffic';

/** "4" or "4%" or "0.04" → 0.04 */
function percent(label: string) {
  return z
    .string({ error: `Enter the ${label}.` })
    .trim()
    .transform((text, ctx) => {
      const n = Number(text.replace('%', '').trim());
      if (!Number.isFinite(n) || n <= 0) {
        ctx.issues.push({ code: 'custom', message: `Enter the ${label} as a percentage, for example 4.`, input: text });
        return z.NEVER;
      }
      return n >= 1 ? n / 100 : n;
    });
}

const intField = (label: string, min: number, max: number) =>
  z.coerce.number({ error: `Enter the ${label}.` }).int(`Enter the ${label} as a whole number.`).min(min).max(max);

const createSchema = z.object({
  landingPageId: z.string({ error: 'Choose the page.' }).min(1).max(64),
  variantVersionId: z.string({ error: 'Choose the variant.' }).min(1).max(64),
  name: z.string({ error: 'Name the test.' }).trim().min(1).max(120),
  hypothesis: z.string().trim().max(600).optional(),
  baselineRate: percent('baseline conversion'),
  minDetectableEffect: percent('smallest improvement worth acting on'),
  sampleSizePerArm: intField('sample size', 10, 10_000_000).optional(),
  maxDurationDays: intField('longest duration', 1, 120),
  purchaseWindowDays: intField('purchase window', 0, 60).optional(),
  trackingLossMinutes: intField('tracking-loss period', 15, 10_080).optional(),
});

export async function createExperimentAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const input = parseForm(createSchema, formData);
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const exp = await createExperiment(ctx, { ...input, hypothesis: input.hypothesis ?? '' });
    revalidatePath('/app/experiments');
    return { id: exp.id };
  });
}

const id = z.string().min(1).max(64);

export async function startExperimentAction(experimentId: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const exp = await startExperiment(ctx, id.parse(experimentId));
    revalidatePath('/app/experiments');
    return { status: exp.status };
  });
}

export async function pauseExperimentAction(experimentId: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const exp = await pauseExperiment(ctx, id.parse(experimentId), 'Paused by a person.');
    revalidatePath('/app/experiments');
    return { status: exp.status };
  });
}

export async function decideExperimentAction(experimentId: string, decision: 'ship_variant' | 'keep_original'): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const exp = await decideExperiment(ctx, id.parse(experimentId), z.enum(['ship_variant', 'keep_original']).parse(decision));
    revalidatePath('/app/experiments');
    revalidatePath('/app/pages');
    revalidatePath('/app', 'layout');
    return { status: exp.status };
  });
}

export async function rollbackExperimentAction(experimentId: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const exp = await rollbackExperiment(ctx, id.parse(experimentId));
    revalidatePath('/app/experiments');
    revalidatePath('/app/pages');
    return { status: exp.status };
  });
}
