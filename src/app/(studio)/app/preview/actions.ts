'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getCtx, requireRole, runAction, type ActionResult } from '@/server/core';
import { decideWeeklyReview, resumePreviewRun } from '@/server/operations';

const id = z.string().trim().min(1).max(64);

/** Pick a stopped preview up again (after a pause, or once the owner dealt with the reason). */
export async function resumePreviewAction(runId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const run = await resumePreviewRun(ctx, id.parse(runId));
    revalidatePath(`/app/preview/${run.id}`);
    revalidatePath('/app', 'layout');
    return { id: run.id };
  });
}

/** The owner's answer to this week's review: run the proposed experiment, or keep the current version. */
export async function decideWeeklyReviewAction(week: string, choice: 'accept' | 'keep'): Promise<ActionResult<{ week: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const parsedWeek = z.string().regex(/^\d{4}-W\d{2}$/).parse(week);
    await decideWeeklyReview(ctx, parsedWeek, z.enum(['accept', 'keep']).parse(choice));
    revalidatePath('/app', 'layout');
    return { week: parsedWeek };
  });
}
