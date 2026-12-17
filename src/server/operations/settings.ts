/**
 * Workspace settings form (Settings): currency, time zone, consent mode, attribution window,
 * assumed fee and clip cost, retention rules and disclosure templates. Validated here, stored
 * through core `updateSettings` (owner only), which checks the rules again.
 */
import { z } from 'zod';
import type { WorkspaceSettings } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import { parseMoney } from '@/lib/money';
import { requireRole, updateSettings, type Ctx, type SettingsPatch } from '@/server/core';

const days = (label: string) =>
  z.coerce
    .number({ error: `Enter ${label} in days.` })
    .int(`Enter ${label} as whole days.`)
    .min(1, `Keep ${label} for at least one day.`)
    .max(3650, `Keep ${label} for at most ten years.`);

const amountText = (label: string) => z.string({ error: `Enter ${label}.` }).trim().min(1, `Enter ${label}.`).max(20);

export const settingsFormSchema = z.object({
  currency: z
    .string({ error: 'Enter a currency code.' })
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code, like USD.')
    .transform((c) => c.toUpperCase()),
  timezone: z.string({ error: 'Enter a time zone.' }).trim().min(1, 'Enter a time zone.').max(64),
  consentMode: z.enum(['opt_in', 'opt_out'], { error: 'Choose how consent works.' }),
  attributionWindowDays: z.coerce
    .number({ error: 'Enter the attribution window in days.' })
    .int('Use whole days.')
    .min(1, 'At least one day.')
    .max(90, 'At most 90 days.'),
  assumedFee: amountText('the assumed fee per order'),
  assumedClipCost: amountText('the cost per finished clip'),
  noAds: z.enum(['on', 'true', '1']).optional(),
  downloadLinkTtlMinutes: z.coerce.number({ error: 'Enter minutes.' }).int().min(5, 'At least 5 minutes.').max(7 * 24 * 60, 'At most a week.'),
  clicksDays: days('clicks'),
  eventsDays: days('page events'),
  sessionsDays: days('sessions'),
  customerEmailDays: days('customer emails'),
  paymentPayloadDays: days('payment event bodies'),
  adLabelTemplate: z
    .string({ error: 'Enter the ad label.' })
    .trim()
    .min(1, 'Enter the ad label.')
    .max(80)
    .refine((t) => t.includes('{product}'), 'The ad label must contain {product}, so every post names what it advertises.'),
  aiPresenterLabel: z.string({ error: 'Enter the AI presenter label.' }).trim().min(1, 'Enter the AI presenter label.').max(80),
  allowedImportHosts: z
    .string()
    .optional()
    .transform((text) =>
      (text ?? '')
        .split(/[\s,]+/)
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
});

export type SettingsFormInput = z.input<typeof settingsFormSchema>;

/** The form as a settings patch. Throws a ValidationError with field messages. */
export function settingsPatchFromForm(raw: Record<string, unknown>): SettingsPatch {
  const parsed = settingsFormSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the settings.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
  }
  const f = parsed.data;
  // Amounts are read in the currency being saved (a currency without cents has no decimals).
  const fee = parseMoney(f.assumedFee, f.currency);
  const clip = parseMoney(f.assumedClipCost, f.currency);
  const amountErrors: Record<string, string[]> = {};
  if (fee === null || fee < 0) amountErrors.assumedFee = ['Enter the assumed fee per order as an amount, for example 0.65.'];
  if (clip === null || clip < 0) amountErrors.assumedClipCost = ['Enter the cost per finished clip as an amount, for example 2.50.'];
  if (Object.keys(amountErrors).length > 0) {
    throw new ValidationError(Object.values(amountErrors)[0]![0]!, { fieldErrors: amountErrors });
  }
  return {
    currency: f.currency,
    timezone: f.timezone,
    consentMode: f.consentMode,
    attributionWindowDays: f.attributionWindowDays,
    assumedFeeMinorPerOrder: fee!,
    assumedClipCostMinor: clip!,
    noAds: f.noAds !== undefined,
    downloadLinkTtlMinutes: f.downloadLinkTtlMinutes,
    retention: {
      clicksDays: f.clicksDays,
      eventsDays: f.eventsDays,
      sessionsDays: f.sessionsDays,
      customerEmailDays: f.customerEmailDays,
      paymentPayloadDays: f.paymentPayloadDays,
    },
    disclosure: { adLabelTemplate: f.adLabelTemplate, aiPresenterLabel: f.aiPresenterLabel },
    allowedImportHosts: f.allowedImportHosts,
  };
}

/** Save the settings form. Owner only. Core validates again and logs what changed. */
export async function saveSettingsForm(ctx: Ctx, raw: Record<string, unknown>): Promise<WorkspaceSettings> {
  requireRole(ctx, 'owner');
  try {
    return await updateSettings(ctx, settingsPatchFromForm(raw));
  } catch (error) {
    // Core names nested fields "retention.clicksDays"; the form names them "clicksDays".
    if (error instanceof ValidationError && error.message.startsWith('timezone:')) {
      throw new ValidationError('Use a time zone name like America/Denver.', { fieldErrors: { timezone: ['Use a time zone name like America/Denver.'] } });
    }
    if (error instanceof ValidationError && error.message.startsWith('allowedImportHosts')) {
      throw new ValidationError('Use plain host names, like example.com.', { fieldErrors: { allowedImportHosts: ['Use plain host names, like example.com.'] } });
    }
    throw error;
  }
}

/* ───────────── realistic presenter (owner) ───────────── */

export const presenterVideoFormSchema = z.object({
  maxAttemptsPerShot: z.coerce
    .number({ error: 'Enter the paid attempts per presenter shot.' })
    .int('Use a whole number.')
    .min(1, 'At least one attempt.')
    .max(10, 'At most 10 attempts.'),
  deleteProviderCopies: z.enum(['on', 'true', '1']).optional(),
  localRenderCost: amountText('what composing a video costs'),
  usdRate: z.string().trim().max(20).optional(),
});

/**
 * Save the realistic presenter settings (presenter-video design §13): paid attempts per shot,
 * whether the provider's copy is deleted after download, what composing a video with generated
 * clips costs here, and the dollar rate a workspace not in US dollars needs for every quote.
 * Owner only; core validates again and logs what changed.
 */
export async function savePresenterVideoSettingsForm(ctx: Ctx, raw: Record<string, unknown>): Promise<WorkspaceSettings> {
  requireRole(ctx, 'owner');
  const parsed = presenterVideoFormSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the presenter settings.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
  }
  const f = parsed.data;
  const currency = ctx.workspace.settings.currency;
  const local = parseMoney(f.localRenderCost, currency);
  if (local === null || local < 0) {
    throw new ValidationError('Enter what composing a video costs as an amount, for example 0.00.', { fieldErrors: { localRenderCost: ['Enter an amount, for example 0.00.'] } });
  }
  let usdRate: number | null = null;
  if (f.usdRate) {
    const rate = Number(f.usdRate.replace(',', '.'));
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1_000_000) {
      throw new ValidationError(`Enter how many ${currency} one US dollar costs, for example 0.92.`, { fieldErrors: { usdRate: [`Enter a number, for example 0.92.`] } });
    }
    usdRate = rate;
  }
  return updateSettings(ctx, { presenterVideo: { maxAttemptsPerShot: f.maxAttemptsPerShot, deleteProviderCopies: f.deleteProviderCopies !== undefined, localRenderCostMinor: local, usdRate } });
}

export const RETENTION_LABELS: Record<keyof WorkspaceSettings['retention'], string> = {
  clicksDays: 'Redirect clicks',
  eventsDays: 'Page events',
  sessionsDays: 'Visitor sessions',
  customerEmailDays: 'Customer email addresses',
  paymentPayloadDays: 'Payment event bodies',
};
