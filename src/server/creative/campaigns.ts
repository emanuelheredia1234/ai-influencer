/**
 * Campaigns and creatives (REQUIREMENTS L1, S3, C1). Every campaign selects one offer version,
 * one presenter version and a primary outcome, and carries a short code ("C1") used in traces.
 * Creatives are the individual videos of a campaign, each with an angle and a code ("B03").
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '@/db/client';
import { campaigns, creatives, presenters, presenterVersions, renders, scriptRevisions } from '@/db/schema';
import type { CampaignPlan, CreativeAngle, PrimaryOutcome } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import { addDays } from '@/lib/time';
import { actorLabel, assertNotHeld, logActivity, requireRole, type Ctx } from '@/server/core';
import { getOfferVersion, getProduct } from '@/server/evidence';
import { ANGLE_LABEL, creativeCode, type Campaign, type Creative, type Render, type ScriptRevision } from './types';

const OUTCOMES = ['sales', 'subscriptions', 'leads', 'traffic', 'awareness'] as const;
const ANGLES = ['product_tour', 'worked_example', 'objection', 'custom'] as const;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.');

const planSchema = z.object({
  priorities: z
    .array(z.object({ title: z.string().trim().min(1).max(200), reason: z.string().trim().max(400), estimatedCostMinor: z.number().int().min(0) }))
    .max(20),
  costCeilingMinor: z.number().int().min(0),
  reason: z.string().trim().max(600),
  stopDate: isoDay,
  weeks: z
    .array(
      z.object({
        week: z.number().int().min(1).max(12),
        name: z.string().trim().min(1).max(40),
        startsOn: isoDay,
        endsOn: isoDay,
        productTours: z.number().int().min(0).max(50),
        workedExamples: z.number().int().min(0).max(50),
        note: z.string().trim().max(300),
      }),
    )
    .max(12)
    .optional(),
  reportingWindowClosesOn: isoDay.optional(),
});

/**
 * The four-week pilot of REQUIREMENTS K1: tours and worked examples alternate in the lead, six
 * of each in total (C1).
 */
export const PILOT_WEEKS = [
  { name: 'Baseline', productTours: 2, workedExamples: 1, note: 'Publish two product tours and one worked example after review.' },
  { name: 'Compare', productTours: 1, workedExamples: 2, note: 'One tour and two worked examples.' },
  { name: 'Investigate', productTours: 2, workedExamples: 1, note: 'Two tours and one worked example.' },
  {
    name: 'Decide',
    productTours: 1,
    workedExamples: 2,
    note: 'One tour and two worked examples. Close the reporting window after the click period, then refresh for later refunds.',
  },
] as const;

/**
 * Dates of the pilot from `start`: four weeks, the stop date at their end, and the day the
 * offer's reporting window closes (stop date + the click period, I1).
 */
export function pilotSchedule(start: Date, clickWindowDays = 7): Required<Pick<CampaignPlan, 'weeks' | 'reportingWindowClosesOn'>> & { stopDate: string } {
  const day = (offset: number) => addDays(start, offset).toISOString().slice(0, 10);
  const weeks = PILOT_WEEKS.map((w, i) => ({ week: i + 1, startsOn: day(i * 7), endsOn: day(i * 7 + 6), ...w }));
  const stopDays = PILOT_WEEKS.length * 7;
  return { weeks, stopDate: day(stopDays), reportingWindowClosesOn: day(stopDays + Math.max(0, clickWindowDays)) };
}

const createCampaignSchema = z.object({
  productId: z.string().min(1).max(64),
  offerVersionId: z.string().min(1).max(64),
  presenterVersionId: z.string().min(1).max(64),
  primaryOutcome: z.enum(OUTCOMES),
  name: z.string().trim().min(1).max(120).optional(),
  budgetCapMinor: z.number().int().min(0).max(100_000_000).nullish(),
  plan: planSchema.nullish(),
  /** Create the first product tour and worked example (A01, B01) with the campaign. */
  starterCreatives: z.boolean().optional(),
});
export type CreateCampaignInput = z.input<typeof createCampaignSchema>;

export interface CampaignSummary extends Campaign {
  productName: string | null;
  presenterName: string | null;
  presenterRevisionNo: number | null;
  creativeCount: number;
  /** Settled production cost of the campaign's renders. Null when nothing was settled yet. */
  productionCostMinor: number | null;
}

export interface CampaignDetail extends CampaignSummary {
  creatives: CreativeSummary[];
}

export interface CreativeSummary extends Creative {
  currentRevision: ScriptRevision | null;
  currentRender: Render | null;
}

/**
 * The default plan of REQUIREMENTS C1: six product tours against six worked examples over four
 * weeks, price and destination stable. Costs at the assumed cost per finished clip.
 */
export function defaultPlan(clipCostMinor: number, now: Date, currency = 'USD', clickWindowDays = 7): CampaignPlan {
  const schedule = pilotSchedule(now, clickWindowDays);
  return {
    priorities: [
      {
        title: 'Six product tours',
        reason: 'Open on the two columns; explain what is included and who should use the printable version.',
        estimatedCostMinor: 6 * clipCostMinor,
      },
      {
        title: 'Six worked examples',
        reason: 'Open on a scheduling problem, solve it with one row, then offer the same sample and price.',
        estimatedCostMinor: 6 * clipCostMinor,
      },
    ],
    costCeilingMinor: 12 * clipCostMinor,
    reason: `Compare two approaches from one product demonstration over four weeks, with price and destination stable. Twelve clips at ${formatMoney(clipCostMinor, currency)} each.`,
    stopDate: schedule.stopDate,
    weeks: schedule.weeks,
    reportingWindowClosesOn: schedule.reportingWindowClosesOn,
  };
}

async function nextCampaignCode(tx: Tx, ctx: Ctx): Promise<string> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`creative:campaign-code:${ctx.workspaceId}`}, 0))`);
  const rows = await tx.select({ code: campaigns.code }).from(campaigns).where(eq(campaigns.workspaceId, ctx.workspaceId));
  let max = 0;
  for (const r of rows) {
    const m = /^C(\d+)$/.exec(r.code);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `C${max + 1}`;
}

/** Create a campaign in preview: nothing is published or charged until the owner approves. */
export async function createCampaign(ctx: Ctx, raw: CreateCampaignInput): Promise<Campaign> {
  requireRole(ctx, 'editor');
  const parsed = createCampaignSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the campaign details.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  const input = parsed.data;
  const product = await getProduct(ctx, input.productId);
  if (!product) throw new NotFoundError('Product');
  const offer = await getOfferVersion(ctx, input.offerVersionId);
  if (!offer || offer.productId !== product.id) {
    throw new ValidationError('Choose an offer version of this product.', { fieldErrors: { offerVersionId: ['Choose an offer version of this product.'] } });
  }
  if (offer.status === 'superseded') {
    throw new ValidationError('That offer version was replaced. Choose the current one.', { fieldErrors: { offerVersionId: ['Choose the current offer version.'] } });
  }
  const settings = ctx.workspace.settings;

  const campaign = await ctx.db(async (tx) => {
    const [pv] = await tx
      .select({ version: presenterVersions, presenter: presenters })
      .from(presenterVersions)
      .innerJoin(presenters, eq(presenters.id, presenterVersions.presenterId))
      .where(and(eq(presenterVersions.workspaceId, ctx.workspaceId), eq(presenterVersions.id, input.presenterVersionId)))
      .limit(1);
    if (!pv) throw new ValidationError('Choose a presenter.', { fieldErrors: { presenterVersionId: ['Choose a presenter.'] } });
    if (pv.version.status === 'retired') {
      throw new ValidationError('That character revision was retired.', { fieldErrors: { presenterVersionId: ['Choose a current revision.'] } });
    }

    const code = await nextCampaignCode(tx, ctx);
    const now = ctx.now();
    const [row] = await tx
      .insert(campaigns)
      .values({
        id: newId('campaign'),
        workspaceId: ctx.workspaceId,
        productId: product.id,
        offerVersionId: offer.id,
        presenterVersionId: pv.version.id,
        name: input.name ?? `${product.name} ${code}`,
        code,
        primaryOutcome: input.primaryOutcome as PrimaryOutcome,
        status: 'preview',
        budgetCapMinor: input.budgetCapMinor ?? null,
        noAds: settings.noAds,
        currency: offer.currency || settings.currency,
        plan: input.plan ?? defaultPlan(settings.assumedClipCostMinor, now, settings.currency, settings.attributionWindowDays),
        isDemo: ctx.workspace.isDemo,
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'campaign.created',
      subjectType: 'campaign',
      subjectId: row!.id,
      campaignId: row!.id,
      productId: product.id,
      summary: `Created campaign ${code} for ${product.name} with ${pv.presenter.name} (revision ${pv.version.revisionNo}), aiming for ${input.primaryOutcome}.`,
      detail: { offerVersionId: offer.id, presenterVersionId: pv.version.id, budgetCapMinor: input.budgetCapMinor ?? null },
    });
    return row!;
  });

  if (input.starterCreatives) {
    await createCreative(ctx, { campaignId: campaign.id, angle: 'product_tour' });
    await createCreative(ctx, { campaignId: campaign.id, angle: 'worked_example' });
  }
  return campaign;
}

async function summarizeCampaigns(tx: Tx, ctx: Ctx, rows: Campaign[]): Promise<CampaignSummary[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const pvIds = rows.map((r) => r.presenterVersionId).filter((v): v is string => Boolean(v));
  const pvs = pvIds.length
    ? await tx
        .select({ id: presenterVersions.id, revisionNo: presenterVersions.revisionNo, name: presenters.name })
        .from(presenterVersions)
        .innerJoin(presenters, eq(presenters.id, presenterVersions.presenterId))
        .where(and(eq(presenterVersions.workspaceId, ctx.workspaceId), inArray(presenterVersions.id, pvIds)))
    : [];
  const counts = await tx
    .select({ campaignId: creatives.campaignId, n: sql<number>`count(*)::int` })
    .from(creatives)
    .where(and(eq(creatives.workspaceId, ctx.workspaceId), inArray(creatives.campaignId, ids)))
    .groupBy(creatives.campaignId);
  const costs = await tx
    .select({ campaignId: creatives.campaignId, cost: sql<number | null>`sum(${renders.actualCostMinor})::int` })
    .from(renders)
    .innerJoin(creatives, eq(creatives.id, renders.creativeId))
    .where(and(eq(renders.workspaceId, ctx.workspaceId), inArray(creatives.campaignId, ids), sql`${renders.actualCostMinor} is not null`))
    .groupBy(creatives.campaignId);
  const products = new Map<string, string | null>();
  for (const r of rows) {
    if (!products.has(r.productId)) products.set(r.productId, (await getProduct(ctx, r.productId))?.name ?? null);
  }
  return rows.map((r) => {
    const pv = pvs.find((p) => p.id === r.presenterVersionId);
    const cost = costs.find((c) => c.campaignId === r.id)?.cost;
    return {
      ...r,
      productName: products.get(r.productId) ?? null,
      presenterName: pv?.name ?? null,
      presenterRevisionNo: pv?.revisionNo ?? null,
      creativeCount: counts.find((c) => c.campaignId === r.id)?.n ?? 0,
      productionCostMinor: cost === undefined || cost === null ? null : Number(cost),
    };
  });
}

export async function listCampaigns(
  ctx: Ctx,
  filters: { productId?: string; status?: Campaign['status']; includeArchived?: boolean } = {},
): Promise<CampaignSummary[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.workspaceId, ctx.workspaceId),
          ...(filters.productId ? [eq(campaigns.productId, filters.productId)] : []),
          ...(filters.status ? [eq(campaigns.status, filters.status)] : []),
          ...(filters.includeArchived || filters.status ? [] : [sql`${campaigns.status} <> 'archived'`]),
        ),
      )
      .orderBy(desc(campaigns.createdAt), desc(campaigns.code));
    return summarizeCampaigns(tx, ctx, rows);
  });
}

/** One campaign with its creatives, their current script revision and render. Null when not in this workspace. */
export async function getCampaign(ctx: Ctx, campaignId: string): Promise<CampaignDetail | null> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const [row] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.workspaceId, ctx.workspaceId), eq(campaigns.id, campaignId)))
      .limit(1);
    if (!row) return null;
    const [summary] = await summarizeCampaigns(tx, ctx, [row]);
    const list = await listCreatives(ctx, { campaignId });
    return { ...summary!, creatives: list };
  });
}

/** Campaign status changes the owner makes: start, pause, complete, archive. */
export async function setCampaignStatus(ctx: Ctx, campaignId: string, status: 'active' | 'paused' | 'completed' | 'archived'): Promise<Campaign> {
  requireRole(ctx, 'owner');
  if (status === 'active') await assertNotHeld(ctx, 'campaign', campaignId);
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(campaigns)
      .set({ status, updatedAt: ctx.now(), ...(status === 'active' ? { startsAt: ctx.now() } : {}), ...(status === 'completed' ? { endsAt: ctx.now() } : {}) })
      .where(and(eq(campaigns.workspaceId, ctx.workspaceId), eq(campaigns.id, campaignId), sql`${campaigns.status} <> 'on_hold'`))
      .returning();
    if (!row) {
      const [exists] = await tx.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.workspaceId, ctx.workspaceId), eq(campaigns.id, campaignId))).limit(1);
      if (!exists) throw new NotFoundError('Campaign');
      throw new ValidationError('This campaign is on hold. Resolve the hold first.');
    }
    await logActivity(ctx, {
      workflow: 'creative',
      action: `campaign.${status}`,
      subjectType: 'campaign',
      subjectId: row.id,
      campaignId: row.id,
      productId: row.productId,
      summary: `Campaign ${row.code} is now ${status}.`,
    });
    return row;
  });
}

/* ───────────── creatives ───────────── */

const createCreativeSchema = z.object({
  campaignId: z.string().min(1).max(64),
  angle: z.enum(ANGLES),
  title: z.string().trim().min(1).max(160).optional(),
  presenterVersionId: z.string().min(1).max(64).optional(),
});
export type CreateCreativeInput = z.input<typeof createCreativeSchema>;

/** Add a creative to a campaign. Its code is the approach letter and a sequence number (B03). */
export async function createCreative(ctx: Ctx, raw: CreateCreativeInput): Promise<Creative> {
  requireRole(ctx, 'editor');
  const input = createCreativeSchema.parse(raw);
  return ctx.db(async (tx) => {
    const [campaign] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.workspaceId, ctx.workspaceId), eq(campaigns.id, input.campaignId)))
      .limit(1)
      .for('update');
    if (!campaign) throw new NotFoundError('Campaign');
    if (campaign.status === 'archived' || campaign.status === 'completed') {
      throw new ValidationError('This campaign is closed. Start a new one to add videos.');
    }
    const angle = input.angle as CreativeAngle;
    const letterRows = await tx
      .select({ code: creatives.code })
      .from(creatives)
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.campaignId, campaign.id)));
    const prefix = creativeCode(angle, 0).slice(0, 1);
    let max = 0;
    for (const r of letterRows) {
      const m = new RegExp(`^${prefix}(\\d+)$`).exec(r.code);
      if (m) max = Math.max(max, Number(m[1]));
    }
    const code = creativeCode(angle, max + 1);
    const now = ctx.now();
    const [row] = await tx
      .insert(creatives)
      .values({
        id: newId('creative'),
        workspaceId: ctx.workspaceId,
        campaignId: campaign.id,
        presenterVersionId: input.presenterVersionId ?? campaign.presenterVersionId,
        code,
        angle,
        title: input.title ?? `${ANGLE_LABEL[angle]} ${code}`,
        status: 'draft',
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'creative',
      action: 'creative.created',
      subjectType: 'creative',
      subjectId: row!.id,
      campaignId: campaign.id,
      productId: campaign.productId,
      summary: `Added ${ANGLE_LABEL[angle].toLowerCase()} ${code} to campaign ${campaign.code}.`,
      detail: { angle, code },
    });
    return row!;
  });
}

export async function getCreative(ctx: Ctx, creativeId: string): Promise<(CreativeSummary & { campaign: Campaign }) | null> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const [row] = await tx
      .select({ creative: creatives, campaign: campaigns })
      .from(creatives)
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), eq(creatives.id, creativeId)))
      .limit(1);
    if (!row) return null;
    const [summary] = await withCurrent(tx, ctx, [row.creative]);
    return { ...summary!, campaign: row.campaign };
  });
}

async function withCurrent(tx: Tx, ctx: Ctx, rows: Creative[]): Promise<CreativeSummary[]> {
  const revIds = rows.map((r) => r.currentScriptRevisionId).filter((v): v is string => Boolean(v));
  const renderIds = rows.map((r) => r.currentRenderId).filter((v): v is string => Boolean(v));
  const revs = revIds.length
    ? await tx.select().from(scriptRevisions).where(and(eq(scriptRevisions.workspaceId, ctx.workspaceId), inArray(scriptRevisions.id, revIds)))
    : [];
  const rnds = renderIds.length ? await tx.select().from(renders).where(and(eq(renders.workspaceId, ctx.workspaceId), inArray(renders.id, renderIds))) : [];
  return rows.map((r) => ({
    ...r,
    currentRevision: revs.find((v) => v.id === r.currentScriptRevisionId) ?? null,
    currentRender: rnds.find((v) => v.id === r.currentRenderId) ?? null,
  }));
}

/** Creatives of the workspace (or one campaign), in code order. */
export async function listCreatives(ctx: Ctx, filters: { campaignId?: string } = {}): Promise<CreativeSummary[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(creatives)
      .where(and(eq(creatives.workspaceId, ctx.workspaceId), ...(filters.campaignId ? [eq(creatives.campaignId, filters.campaignId)] : [])))
      .orderBy(asc(creatives.code), asc(creatives.createdAt));
    return withCurrent(tx, ctx, rows);
  });
}
