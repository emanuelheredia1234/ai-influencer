/**
 * The decision log page (REQUIREMENTS R2): activity filtered by workflow, campaign, product or
 * order, newest first, with "load more"; and the access log for owners (F6).
 */
import { z } from 'zod';
import type { WorkflowName } from '@/db/types';
import { getJob, listAccessLog, listActivity, requireRole, type AccessEntry, type ActivityEntry, type Ctx } from '@/server/core';

export const WORKFLOWS: readonly WorkflowName[] = [
  'coordinator',
  'product_research',
  'creative',
  'distribution',
  'measurement',
  'quality',
  'commerce',
  'security',
  'system',
];

export const WORKFLOW_LABEL: Record<WorkflowName, string> = {
  coordinator: 'Coordinator',
  product_research: 'Product research',
  creative: 'Creative',
  distribution: 'Distribution',
  measurement: 'Measurement',
  quality: 'Quality',
  commerce: 'Commerce',
  security: 'Security',
  system: 'System',
};

const idText = z
  .string()
  .trim()
  .max(64)
  .regex(/^[A-Za-z0-9_-]*$/, 'Use an id like ord_… as shown on the record.');

export const activityFiltersSchema = z.object({
  workflow: z.enum(WORKFLOWS as [WorkflowName, ...WorkflowName[]]).optional().catch(undefined),
  campaign: idText.optional().catch(undefined),
  product: idText.optional().catch(undefined),
  order: idText.optional().catch(undefined),
  /** A job id (links from a failed job in the owner's queue). */
  job: idText.optional().catch(undefined),
  before: idText.optional().catch(undefined),
  limit: z.coerce.number().int().min(10).max(200).optional().catch(undefined),
});

export type ActivityFilters = z.output<typeof activityFiltersSchema>;

/** Filters from the page's query string. Unknown or malformed values are ignored, never trusted. */
export function parseActivityFilters(query: Record<string, string | string[] | undefined>): ActivityFilters {
  const flat = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]).filter(([, v]) => v !== undefined && v !== ''));
  return activityFiltersSchema.parse(flat);
}

export interface ActivityPage {
  entries: ActivityEntry[];
  /** Cursor for "load more", or null at the end. */
  nextBefore: string | null;
  filters: ActivityFilters;
}

const PAGE = 50;

/** One page of the activity log, newest first. */
export async function activityPage(ctx: Ctx, filters: ActivityFilters): Promise<ActivityPage> {
  requireRole(ctx, 'viewer');
  const limit = filters.limit ?? PAGE;
  // A failed job is logged against what it worked on; follow the job to that subject.
  let subject: { type: string; id: string } | undefined;
  if (filters.job) {
    const job = await getJob(ctx, filters.job);
    const named = job?.payload.$subject as { type?: unknown; id?: unknown } | undefined;
    subject = named && typeof named.type === 'string' && typeof named.id === 'string' ? { type: named.type, id: named.id } : { type: 'job', id: filters.job };
  }
  const rows = await listActivity(ctx, {
    workflow: filters.workflow,
    campaignId: filters.campaign || undefined,
    productId: filters.product || undefined,
    orderId: filters.order || undefined,
    subject,
    before: filters.before || undefined,
    limit: limit + 1,
  });
  const entries = rows.slice(0, limit);
  return { entries, nextBefore: rows.length > limit ? (entries[entries.length - 1]?.id ?? null) : null, filters };
}

/** Access decisions for private files (downloads, renders, sample pages). Owner only. */
export async function accessLogPage(ctx: Ctx, opts: { decision?: 'allow' | 'deny'; limit?: number } = {}): Promise<AccessEntry[]> {
  requireRole(ctx, 'owner');
  return listAccessLog(ctx, { decision: opts.decision, limit: opts.limit ?? 50 });
}
