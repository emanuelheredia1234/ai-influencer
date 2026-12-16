/**
 * Loading one reporting month: the ledger postings, the marketing credit of their orders and
 * the creatives and campaigns they belong to. Queries only; the arithmetic is in calc.ts and
 * buckets.ts.
 */
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { isPeriod, periodOf } from '@/lib/time';
import type { CreativeAngle, PrimaryOutcome } from '@/db/types';
import { monthPostings, type LedgerPosting } from '@/server/commerce';
import { listCampaigns, listCreatives } from '@/server/creative';
import { sampleClock, type Ctx } from '@/server/core';
import { listAttributions, periodBounds } from '@/server/traffic';
import { bucketPostings, type Credit, type CurrencyBuckets } from './buckets';

export const periodSchema = z.string().refine(isPeriod, { message: 'A period looks like 2026-12.' });

/**
 * The month reports show when none is chosen: the current month in the workspace time zone.
 * A finished sample workspace is a fixed record, so for it this is the month its clock stopped
 * in (December 2026), whatever the real date is.
 */
export async function currentPeriod(ctx: Ctx): Promise<string> {
  const now = (await sampleClock(ctx)) ?? ctx.now();
  return periodOf(now, ctx.workspace.settings.timezone);
}

/** The requested period, or `currentPeriod`. */
export async function resolvePeriod(ctx: Ctx, period?: string | null): Promise<string> {
  if (period === undefined || period === null || period === '') return currentPeriod(ctx);
  const parsed = periodSchema.safeParse(period);
  if (!parsed.success) throw new ValidationError('A period looks like 2026-12.');
  return parsed.data;
}

/** The month before `period`. */
export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/** A campaign as the reports use it (creative `listCampaigns`, archived ones included). */
export interface CampaignRow {
  id: string;
  code: string;
  name: string;
  productId: string;
  primaryOutcome: PrimaryOutcome;
  status: string;
  currency: string;
  presenterVersionId: string | null;
}

/** A creative as the reports use it (creative `listCreatives`). */
export interface CreativeRow {
  id: string;
  code: string;
  title: string;
  angle: CreativeAngle;
  status: string;
  campaignId: string;
  presenterVersionId: string | null;
}

/** Every campaign of the workspace, oldest first. */
async function campaignRows(ctx: Ctx): Promise<CampaignRow[]> {
  const list = await listCampaigns(ctx, { includeArchived: true });
  return list
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      productId: c.productId,
      primaryOutcome: c.primaryOutcome,
      status: c.status,
      currency: c.currency,
      presenterVersionId: c.presenterVersionId,
    }));
}

/** Every creative of the workspace, by code. */
async function creativeRows(ctx: Ctx): Promise<CreativeRow[]> {
  const list = await listCreatives(ctx);
  return list
    .sort((a, b) => a.code.localeCompare(b.code) || a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      code: c.code,
      title: c.title,
      angle: c.angle,
      status: c.status,
      campaignId: c.campaignId,
      presenterVersionId: c.presenterVersionId,
    }));
}

export interface Month {
  period: string;
  start: Date;
  end: Date;
  postings: LedgerPosting[];
  creatives: CreativeRow[];
  creativeById: Map<string, CreativeRow>;
  campaigns: CampaignRow[];
  campaignById: Map<string, CampaignRow>;
  credits: Map<string, Credit>;
  buckets: CurrencyBuckets[];
}

export async function loadMonth(ctx: Ctx, period: string): Promise<Month> {
  const { start, end } = periodBounds(period, ctx.workspace.settings.timezone);
  // One after another: each read is its own short workspace transaction.
  const postings = await monthPostings(ctx, period);
  const creatives = await creativeRows(ctx);
  const campaigns = await campaignRows(ctx);
  const orderIds = [...new Set(postings.flatMap((p) => (p.orderId ? [p.orderId] : [])))];
  const attributions = orderIds.length > 0 ? await listAttributions(ctx, { orderIds }) : [];
  const credits = new Map<string, Credit>(
    attributions.map((a) => [
      a.orderId,
      {
        creditKind: a.creditKind,
        creativeId: a.creativeId,
        campaignId: a.campaignId,
        presenterId: a.presenterId,
      },
    ]),
  );
  const creativeById = new Map(creatives.map((c) => [c.id, c]));
  const buckets = bucketPostings(postings, credits, new Set(creativeById.keys()), ctx.workspace.settings.currency);
  return {
    period,
    start,
    end,
    postings,
    creatives,
    creativeById,
    campaigns,
    campaignById: new Map(campaigns.map((c) => [c.id, c])),
    credits,
    buckets,
  };
}
