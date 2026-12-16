/**
 * Loading one reporting month: the ledger postings, the marketing credit of their orders and
 * the creatives and campaigns they belong to. Queries only; the arithmetic is in calc.ts and
 * buckets.ts.
 */
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { isPeriod, periodOf } from '@/lib/time';
import type { Ctx } from '@/server/core';
import { listAttributions, periodBounds } from '@/server/traffic';
import { bucketPostings, type Credit, type CurrencyBuckets } from './buckets';
import { readCampaigns, readCreatives, readLedgerPostings, type CampaignRow, type CreativeRow, type PostingRow } from './external-reads';

export const periodSchema = z.string().refine(isPeriod, { message: 'A period looks like 2026-12.' });

/** The requested period, or the current month in the workspace time zone. */
export function resolvePeriod(ctx: Ctx, period?: string | null): string {
  if (period === undefined || period === null || period === '') return periodOf(ctx.now(), ctx.workspace.settings.timezone);
  const parsed = periodSchema.safeParse(period);
  if (!parsed.success) throw new ValidationError('A period looks like 2026-12.');
  return parsed.data;
}

/** The month before `period`. */
export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export interface Month {
  period: string;
  start: Date;
  end: Date;
  postings: PostingRow[];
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
  const postings = await readLedgerPostings(ctx, period);
  const creatives = await readCreatives(ctx);
  const campaigns = await readCampaigns(ctx);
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
