/**
 * Platform metrics (REQUIREMENTS M2): aggregate views, likes, comments and shares per published
 * post, as the platform reports them (evidence label `observed`). A metric the platform does not
 * report is stored as null (unknown), never as zero. Upload-Post allows 100 live post-analytics
 * reads per 5 minutes; the import stays under 90 per workspace and waits otherwise.
 */
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { platformMetrics, publications } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { errorMessage } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { MINUTE } from '@/lib/time';
import { enqueueJob, logActivity, requireRole, type Ctx, type Job, type JobOutcome } from '@/server/core';
import { PublishingError, sanitizeMessage } from '@/server/providers/publishing';
import { periodBounds } from '@/server/traffic';
import { publishingProviderFor } from './provider';
import { loadPublication } from './publications';
import { recentApiMetricCount } from './release';
import { PUBLICATION_SUBJECT } from './types';

export const METRICS_RATE = { windowMs: 5 * MINUTE, maxPerWindow: 90 };

function metric(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export async function handleMetricsImport(job: Job, ctx: Ctx): Promise<JobOutcome> {
  const pub = await loadPublication(ctx, String(job.payload.publicationId ?? ''));
  if (!pub || pub.isAccessTest) return { status: 'succeeded', result: { skipped: 'missing' } };
  if (!['published', 'verified'].includes(pub.status) || !pub.providerResult.sent) return { status: 'succeeded', result: { skipped: pub.status } };
  if ((await recentApiMetricCount(ctx, METRICS_RATE.windowMs)) >= METRICS_RATE.maxPerWindow) {
    return { status: 'retry', error: 'Waiting for the analytics rate limit (100 reads per 5 minutes).', delayMs: METRICS_RATE.windowMs };
  }
  const provider = await publishingProviderFor(ctx);
  let rows;
  try {
    rows = await provider.analytics(pub.providerRequestId ?? pub.idempotencyKey);
  } catch (error) {
    if (error instanceof PublishingError && (error.reason === 'rate_limited' || error.reason === 'quota')) {
      return { status: 'retry', error: 'Analytics rate limit reached.', delayMs: Math.max(METRICS_RATE.windowMs, (error.retryAfterSeconds ?? 0) * 1000) };
    }
    return { status: 'retry', error: sanitizeMessage(errorMessage(error)) ?? 'Analytics read failed.', delayMs: 10 * MINUTE };
  }
  const row = rows.find((r) => r.platform === pub.channel);
  const values = { views: metric(row?.views), likes: metric(row?.likes), comments: metric(row?.comments), shares: metric(row?.shares) };
  if (!row || Object.values(values).every((v) => v === null)) {
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'metrics.unavailable',
      summary: `No ${pub.channel} metrics reported yet${row?.error ? ` (${sanitizeMessage(row.error)})` : ''}. Views stay unknown.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
    });
    return { status: 'succeeded', result: { recorded: false } };
  }
  await ctx.db(async (tx) => {
    await tx.insert(platformMetrics).values({
      id: newId('platformMetric'),
      workspaceId: ctx.workspaceId,
      publicationId: pub.id,
      capturedAt: ctx.now(),
      ...values,
      label: 'observed',
      raw: { source: 'api', checkpoint: String(job.payload.checkpoint ?? 'manual'), platform: pub.channel, postId: row.postId ?? null, provider: provider.id },
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'metrics.imported',
      summary: `${pub.channel} reported ${values.views ?? '—'} views for this post (observed, from the platform).`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
    });
  });
  return { status: 'succeeded', result: { recorded: true, views: values.views } };
}

/** Queue a fresh metrics read for every live post (button "Refresh views"). Editors. */
export async function importMetricsNow(ctx: Ctx): Promise<{ queued: number }> {
  requireRole(ctx, 'editor');
  const rows = await ctx.db((tx) =>
    tx
      .select({ id: publications.id, campaignId: publications.campaignId })
      .from(publications)
      .where(and(eq(publications.workspaceId, ctx.workspaceId), eq(publications.isAccessTest, false), inArray(publications.status, ['published', 'verified']))),
  );
  const bucket = Math.floor(ctx.now().getTime() / (15 * MINUTE));
  let queued = 0;
  for (const [i, row] of rows.entries()) {
    const { created } = await enqueueJob(ctx, {
      type: 'metrics.import',
      taskKey: `metrics.import:${row.id}:manual:${bucket}`,
      payload: { publicationId: row.id, checkpoint: 'manual', campaignId: row.campaignId },
      subject: { type: PUBLICATION_SUBJECT, id: row.id },
      // Spread the reads so a large library stays under the provider's limit.
      runAt: new Date(ctx.now().getTime() + Math.floor(i / METRICS_RATE.maxPerWindow) * METRICS_RATE.windowMs),
      maxAttempts: 10,
    });
    if (created) queued++;
  }
  return { queued };
}

/** Insert a metrics push from the `post_analytics_updated` webhook. Deduped by delivery id. */
export async function recordWebhookMetrics(
  ctx: Ctx,
  pubId: string,
  input: { deliveryId: string; checkpoint: string | null; postId: string | null; platform: string; views: number | null; likes: number | null; comments: number | null; shares: number | null },
): Promise<boolean> {
  return ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`upload_post_delivery:${ctx.workspaceId}:${input.deliveryId}`}, 0))`);
    const [existing] = await tx
      .select({ id: platformMetrics.id })
      .from(platformMetrics)
      .where(
        and(
          eq(platformMetrics.workspaceId, ctx.workspaceId),
          eq(platformMetrics.publicationId, pubId),
          sql`${platformMetrics.raw}->>'deliveryId' = ${input.deliveryId}`,
        ),
      )
      .limit(1);
    if (existing) return false;
    if ([input.views, input.likes, input.comments, input.shares].every((v) => v === null)) return false;
    await tx.insert(platformMetrics).values({
      id: newId('platformMetric'),
      workspaceId: ctx.workspaceId,
      publicationId: pubId,
      capturedAt: ctx.now(),
      views: input.views,
      likes: input.likes,
      comments: input.comments,
      shares: input.shares,
      label: 'observed',
      raw: { source: 'webhook', deliveryId: input.deliveryId, checkpoint: input.checkpoint, platform: input.platform, postId: input.postId },
    });
    return true;
  });
}

export interface CreativeViews {
  creativeId: string;
  campaignId: string;
  /** Sum of the latest platform-reported views of each of the creative's posts. */
  views: number;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  /** How the number was obtained (platform aggregates are `observed`). */
  label: EvidenceLabel;
  publications: number;
  capturedAt: Date;
}

/**
 * Platform views per creative (M2), with the evidence label. For each publication the latest
 * capture (before the end of `period`, when given) is taken; views are lifetime aggregates the
 * platform supplies. Creatives without any capture are absent: their views are unknown, not 0.
 */
export async function viewsByCreative(ctx: Ctx, opts: { period?: string; campaignId?: string } = {}): Promise<CreativeViews[]> {
  requireRole(ctx, 'viewer');
  const until = opts.period ? periodBounds(opts.period, ctx.workspace.settings.timezone).end : null;
  const rows = await ctx.db((tx) =>
    tx
      .select({ metric: platformMetrics, creativeId: publications.creativeId, campaignId: publications.campaignId })
      .from(platformMetrics)
      .innerJoin(publications, and(eq(publications.id, platformMetrics.publicationId), eq(publications.workspaceId, platformMetrics.workspaceId)))
      .where(
        and(
          eq(platformMetrics.workspaceId, ctx.workspaceId),
          eq(publications.isAccessTest, false),
          ...(until ? [lt(platformMetrics.capturedAt, until)] : []),
          ...(opts.campaignId ? [eq(publications.campaignId, opts.campaignId)] : []),
        ),
      )
      .orderBy(desc(platformMetrics.capturedAt), desc(platformMetrics.id)),
  );
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (row.metric.views === null) continue;
    if (!latest.has(row.metric.publicationId)) latest.set(row.metric.publicationId, row);
  }
  const rank: Record<EvidenceLabel, number> = { observed: 0, self_reported: 1, modeled: 2, unknown: 3 };
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  const out = new Map<string, CreativeViews>();
  for (const row of latest.values()) {
    const m = row.metric;
    const prev = out.get(row.creativeId);
    if (!prev) {
      out.set(row.creativeId, {
        creativeId: row.creativeId,
        campaignId: row.campaignId,
        views: m.views ?? 0,
        likes: m.likes,
        comments: m.comments,
        shares: m.shares,
        label: m.label,
        publications: 1,
        capturedAt: m.capturedAt,
      });
      continue;
    }
    prev.views += m.views ?? 0;
    prev.likes = add(prev.likes, m.likes);
    prev.comments = add(prev.comments, m.comments);
    prev.shares = add(prev.shares, m.shares);
    prev.label = rank[m.label] > rank[prev.label] ? m.label : prev.label;
    prev.publications += 1;
    if (m.capturedAt > prev.capturedAt) prev.capturedAt = m.capturedAt;
  }
  return [...out.values()].sort((a, b) => b.views - a.views);
}
