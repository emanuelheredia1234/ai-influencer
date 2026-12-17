'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { parseMoney } from '@/lib/money';
import { formDataToObject, getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import {
  grantScope,
  pauseMarketing,
  removeWorkspaceKey,
  resumeMarketing,
  revokeScope,
  savePresenterVideoSettingsForm,
  saveSettingsForm,
  saveWorkspaceKey,
  validateConnection,
  type ConnectionRow,
} from '@/server/operations';

/* ───────────── workspace settings ───────────── */

export async function saveSettingsAction(_previous: ActionResult<{ saved: boolean }> | null, formData: FormData): Promise<ActionResult<{ saved: boolean }>> {
  return runAction(async () => {
    const raw = formDataToObject(formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await saveSettingsForm(ctx, raw);
    revalidatePath('/app', 'layout');
    return { saved: true };
  });
}

/** The realistic presenter settings: attempts per shot, provider copies, composition cost, dollar rate. */
export async function savePresenterVideoSettingsAction(_previous: ActionResult<{ saved: boolean }> | null, formData: FormData): Promise<ActionResult<{ saved: boolean }>> {
  return runAction(async () => {
    const raw = formDataToObject(formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await savePresenterVideoSettingsForm(ctx, raw);
    revalidatePath('/app/settings');
    revalidatePath('/app/settings/connections');
    return { saved: true };
  });
}

/* ───────────── pause control (W3) ───────────── */

export async function pauseAction(_previous: ActionResult<{ cancelled: number }> | null, formData: FormData): Promise<ActionResult<{ cancelled: number }>> {
  return runAction(async () => {
    const input = parseForm(z.object({ reason: z.string().trim().max(200, 'Keep the reason under 200 characters.').optional() }), formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await pauseMarketing(ctx, input.reason);
    revalidatePath('/app', 'layout');
    return { cancelled: result.cancelled };
  });
}

export async function resumeAction(): Promise<ActionResult<{ changed: boolean }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const result = await resumeMarketing(ctx);
    revalidatePath('/app', 'layout');
    return result;
  });
}

/* ───────────── automation scopes (W2) ───────────── */

export async function grantScopeAction(_previous: ActionResult<{ id: string }> | null, formData: FormData): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const raw = formDataToObject(formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const text = typeof raw.maxCost === 'string' ? raw.maxCost : '0';
    const maxCostMinor = parseMoney(text, ctx.workspace.settings.currency);
    if (maxCostMinor === null || maxCostMinor < 0) {
      throw new ValidationError('Enter the maximum cost as an amount, for example 5.00.', { fieldErrors: { maxCost: ['Enter an amount, for example 5.00.'] } });
    }
    const scope = await grantScope(ctx, {
      action: raw.action as 'publication.publish',
      connectedAccountId: typeof raw.connectedAccountId === 'string' ? raw.connectedAccountId : undefined,
      days: Array.isArray(raw.days) ? (raw.days as string[]) : [],
      startHour: raw.startHour,
      endHour: raw.endHour,
      maxCostMinor,
      maxActions: raw.maxActions,
      validDays: raw.validDays,
    });
    revalidatePath('/app/settings/permissions');
    return { id: scope.id };
  });
}

export async function revokeScopeAction(scopeId: string): Promise<ActionResult<{ id: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const scope = await revokeScope(ctx, z.string().min(1).max(64).parse(scopeId));
    revalidatePath('/app/settings/permissions');
    return { id: scope.id };
  });
}

/* ───────────── workspace keys (Connections) ───────────── */

export async function saveKeyAction(_previous: ActionResult<{ masked: string | null }> | null, formData: FormData): Promise<ActionResult<{ masked: string | null }>> {
  return runAction(async () => {
    const input = parseForm(z.object({ provider: z.string({ error: 'Choose which key this is.' }).max(40), secret: z.string({ error: 'Paste the key.' }).max(500) }), formData);
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const summary = await saveWorkspaceKey(ctx, input.provider, input.secret);
    revalidatePath('/app/settings/connections');
    // Only the masked form ever goes back to the browser.
    return { masked: summary.masked };
  });
}

export async function removeKeyAction(provider: string): Promise<ActionResult<{ removed: boolean }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const removed = await removeWorkspaceKey(ctx, z.string().max(40).parse(provider));
    revalidatePath('/app/settings/connections');
    return { removed };
  });
}

export async function validateConnectionAction(key: string): Promise<ActionResult<Pick<ConnectionRow, 'mode' | 'detail'>>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const row = await validateConnection(ctx, z.enum(['llm', 'publishing']).parse(key));
    revalidatePath('/app/settings/connections');
    return { mode: row.mode, detail: row.detail };
  });
}
