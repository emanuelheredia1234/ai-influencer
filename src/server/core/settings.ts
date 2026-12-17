import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { workspaces } from '@/db/schema';
import type { PresenterVideoSettings, WorkspaceSettings } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { logActivity } from './activity';
import { requireRole, resolveWorkspaceSettings, type Ctx } from './context';

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const minor = z.number().int().min(0).max(100_000_000);
const days = z.number().int().min(1).max(3650);

const settingsPatchSchema = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code, like USD.')
      .transform((c) => c.toUpperCase()),
    timezone: z.string().trim().refine(isTimeZone, 'Use a timezone name like America/Denver.'),
    consentMode: z.enum(['opt_in', 'opt_out']),
    attributionWindowDays: z.number().int().min(1).max(90),
    attributionRuleVersion: z.string().trim().min(1).max(64),
    assumedFeeMinorPerOrder: minor,
    assumedClipCostMinor: minor,
    sharedToolsMinorPerMonth: minor,
    monthlyCapMinor: minor,
    noAds: z.boolean(),
    downloadLinkTtlMinutes: z
      .number()
      .int()
      .min(5)
      .max(7 * 24 * 60),
    retention: z
      .object({
        clicksDays: days,
        eventsDays: days,
        sessionsDays: days,
        customerEmailDays: days,
        paymentPayloadDays: days,
      })
      .partial()
      .strict(),
    allowedImportHosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Use plain host names, like example.com.'),
      )
      .max(50),
    disclosure: z
      .object({
        adLabelTemplate: z.string().trim().min(1).max(80),
        aiPresenterLabel: z.string().trim().min(1).max(80),
      })
      .partial()
      .strict(),
    presenterVideo: z
      .object({
        maxAttemptsPerShot: z.number().int().min(1).max(10),
        deleteProviderCopies: z.boolean(),
        localRenderCostMinor: minor,
        /** Units of the workspace currency per US dollar. Null clears it. */
        usdRate: z.number().finite().gt(0).max(1_000_000).nullable(),
      })
      .partial()
      .strict(),
  })
  .partial()
  .strict();

/** Defaults for the realistic presenter settings (presenter-video design §13). */
export const DEFAULT_PRESENTER_VIDEO_SETTINGS: PresenterVideoSettings = {
  maxAttemptsPerShot: 2,
  deleteProviderCopies: true,
  localRenderCostMinor: 0,
  usdRate: null,
};

/** The workspace's presenter video settings with defaults for anything not set. */
export function resolvePresenterVideoSettings(settings: Pick<WorkspaceSettings, 'presenterVideo'>): PresenterVideoSettings {
  const stored = settings.presenterVideo ?? {};
  const pick = <K extends keyof PresenterVideoSettings>(key: K, valid: (v: unknown) => boolean): PresenterVideoSettings[K] =>
    (valid(stored[key]) ? stored[key] : DEFAULT_PRESENTER_VIDEO_SETTINGS[key]) as PresenterVideoSettings[K];
  return {
    maxAttemptsPerShot: pick('maxAttemptsPerShot', (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 10),
    deleteProviderCopies: pick('deleteProviderCopies', (v) => typeof v === 'boolean'),
    localRenderCostMinor: pick('localRenderCostMinor', (v) => Number.isSafeInteger(v) && (v as number) >= 0),
    usdRate: pick('usdRate', (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v > 0)),
  };
}

export type SettingsPatch = z.input<typeof settingsPatchSchema>;

/** The workspace's settings as stored now, with defaults for anything not yet set. */
export async function getSettings(ctx: Ctx): Promise<WorkspaceSettings> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)).limit(1),
  );
  if (!rows[0]) throw new NotFoundError('Workspace');
  return resolveWorkspaceSettings(rows[0].settings);
}

/**
 * Change workspace settings. Owner only. Only the given keys change; `retention` and
 * `disclosure` merge key by key. The monthly cap and shared tools here are the defaults
 * offered when a month's budget is approved; they do not change a budget that already exists.
 */
export async function updateSettings(ctx: Ctx, patch: SettingsPatch): Promise<WorkspaceSettings> {
  requireRole(ctx, 'owner');
  const parsed = settingsPatchSchema.safeParse(patch);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new ValidationError(first ? `${first.path.join('.') || 'settings'}: ${first.message}` : 'Invalid settings.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  // Keys given as `undefined` mean "leave as is", not "clear".
  const change = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as typeof parsed.data;

  return ctx.db(async (tx) => {
    // Lock the row: two owners saving different keys must not overwrite each other.
    const [row] = await tx
      .select({ settings: workspaces.settings })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspaceId))
      .limit(1)
      .for('update');
    if (!row) throw new NotFoundError('Workspace');

    const current = resolveWorkspaceSettings(row.settings);
    const next: WorkspaceSettings = {
      ...current,
      ...change,
      retention: { ...current.retention, ...change.retention },
      disclosure: { ...current.disclosure, ...change.disclosure },
      ...(change.presenterVideo ? { presenterVideo: { ...current.presenterVideo, ...change.presenterVideo } } : {}),
    };
    if (next.sharedToolsMinorPerMonth > next.monthlyCapMinor) {
      throw new ValidationError('Shared tools cannot exceed the monthly limit.');
    }
    if (!next.disclosure.adLabelTemplate.includes('{product}')) {
      throw new ValidationError('The ad label must contain {product}, so every post names what it advertises.');
    }

    const changed = (Object.keys(change) as (keyof WorkspaceSettings)[]).filter(
      (key) => JSON.stringify(current[key]) !== JSON.stringify(next[key]),
    );
    if (changed.length === 0) return current;

    await tx.update(workspaces).set({ settings: next }).where(eq(workspaces.id, ctx.workspaceId));
    await logActivity(ctx, {
      workflow: 'system',
      action: 'settings.updated',
      subjectType: 'workspace',
      subjectId: ctx.workspaceId,
      summary: `Changed workspace settings: ${changed.join(', ')}.`,
      detail: { changed: Object.fromEntries(changed.map((key) => [key, { from: current[key], to: next[key] }])) },
    });
    return next;
  });
}
