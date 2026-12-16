/**
 * Upload-Post webhook intake (POST /api/webhooks/upload-post).
 *
 * 1. The signature is verified on the exact raw body (HMAC-SHA256 over "<timestamp>.<body>",
 *    five-minute tolerance) with UPLOAD_POST_WEBHOOK_SECRET before anything is trusted.
 * 2. Only normalised fields are used. The body is never stored: provider error bodies can carry
 *    a `feedback` object addressed to automated agents, and payloads carry the account email.
 * 3. Deliveries are at-least-once: `upload_completed` queues `publication.reconcile` under the
 *    task key `upload_post.delivery:<delivery id>`, so a repeated delivery queues nothing. The
 *    reconcile reads the provider's status itself; the webhook only says "look now".
 * 4. Account events update only the mirrored account with the same platform account id (the
 *    profile name is not unique across Upload-Post accounts) and never re-enable a revoked one
 *    or swap in a different account: `syncAccounts` does that with the workspace's own key.
 *    Analytics pushes are stored once per delivery id.
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { connectedAccounts, publications } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { enqueueJob, logActivity, systemCtx, type Ctx } from '@/server/core';
import { PublishingError, verifyUploadPostWebhook, type HeaderSource, type WebhookEvent } from '@/server/providers/publishing';
import { recordWebhookMetrics } from './metrics';
import { PUBLICATION_SUBJECT, UPLOAD_POST } from './types';

export interface WebhookResult {
  status: 'queued' | 'duplicate' | 'updated' | 'unchanged' | 'ignored' | 'unmatched';
  event: string;
  matched: number;
}

/** The webhook secret: the deployment's UPLOAD_POST_WEBHOOK_SECRET. */
export function uploadPostWebhookSecret(): string | null {
  const value = process.env.UPLOAD_POST_WEBHOOK_SECRET?.trim();
  return value ? value : null;
}

/**
 * Verify and route one delivery. Throws `PublishingError` with reason `auth` (signature, missing
 * secret or stale timestamp) or `validation` (not JSON); the route answers 401 / 400 to those so
 * Upload-Post does not retry them.
 */
export async function handleUploadPostWebhook(rawBody: string, headers: HeaderSource, opts: { now: Date; secret?: string | null }): Promise<WebhookResult> {
  const secret = opts.secret ?? uploadPostWebhookSecret();
  if (!secret) throw new PublishingError('auth', 'No Upload-Post webhook secret is configured.', { providerCode: 'missing_secret' });
  const event = verifyUploadPostWebhook(rawBody, headers, secret, opts.now);
  const deliveryId = event.deliveryId ?? `body-${sha256Hex(rawBody).slice(0, 32)}`;

  if (event.event === 'upload_completed' || (!event.event.startsWith('social_account_') && event.event !== 'post_analytics_updated' && (event.requestId || event.externalId))) {
    return uploadEvent(event, deliveryId, opts.now);
  }
  if (event.event.startsWith('social_account_')) return accountEvent(event, opts.now);
  if (event.event === 'post_analytics_updated') return metricsEvent(event, deliveryId, opts.now);
  return { status: 'ignored', event: event.event, matched: 0 };
}

async function webhookCtx(workspaceId: string, now: Date): Promise<Ctx> {
  return systemCtx(workspaceId, { actorType: 'webhook', actorName: 'Upload-Post', now: () => now });
}

async function uploadEvent(event: WebhookEvent, deliveryId: string, now: Date): Promise<WebhookResult> {
  const keys = [event.requestId, event.externalId].filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255);
  if (keys.length === 0) return { status: 'unmatched', event: event.event, matched: 0 };
  const matches = await withSystem((tx) =>
    tx
      .select({ id: publications.id, workspaceId: publications.workspaceId, campaignId: publications.campaignId })
      .from(publications)
      .where(
        or(
          ...(event.requestId ? [eq(publications.idempotencyKey, event.requestId), eq(publications.providerRequestId, event.requestId)] : []),
          ...(event.externalId ? [eq(publications.id, event.externalId)] : []),
        ),
      )
      .limit(5),
  );
  if (matches.length === 0) return { status: 'unmatched', event: event.event, matched: 0 };
  let created = 0;
  for (const match of matches) {
    const ctx = await webhookCtx(match.workspaceId, now);
    await ctx.db(async () => {
      const queued = await enqueueJob(ctx, {
        type: 'publication.reconcile',
        taskKey: `upload_post.delivery:${deliveryId}:${match.id}`,
        payload: { publicationId: match.id, campaignId: match.campaignId, source: 'webhook', event: event.event, platform: event.platform },
        subject: { type: PUBLICATION_SUBJECT, id: match.id },
        maxAttempts: 5,
      });
      if (queued.created) {
        created++;
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'publication.webhook',
          summary: `Upload-Post reported ${event.platform ?? 'a platform'} finished${event.outcome ? ` (${event.outcome.state.replace('_', ' ')})` : ''}. Checking the status.`,
          subjectType: PUBLICATION_SUBJECT,
          subjectId: match.id,
          detail: { deliveryId, event: event.event, attempt: event.attempt },
          campaignId: match.campaignId,
        });
      }
    });
  }
  return { status: created > 0 ? 'queued' : 'duplicate', event: event.event, matched: matches.length };
}

async function accountEvent(event: WebhookEvent, now: Date): Promise<WebhookResult> {
  if (!event.profile || !event.account) return { status: 'unmatched', event: event.event, matched: 0 };
  const platform = event.account.platform;
  const profile = event.profile;
  const allRows = await withSystem((tx) =>
    tx
      .select()
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.provider, UPLOAD_POST),
          eq(connectedAccounts.kind, 'social_account'),
          eq(connectedAccounts.platform, platform),
          sql`lower(${connectedAccounts.externalRef}) = lower(${profile})`,
        ),
      )
      .limit(20),
  );
  // A delivery is signed with one deployment secret and names a profile username, which is not
  // unique: two workspaces with their own Upload-Post keys can both have "mondaymap". So the
  // profile name alone never selects a row. Only the platform's own account id (globally unique
  // per platform) does, and only for the account already mirrored with that id. A different
  // account appearing, or a revoked one coming back, is left to `syncAccounts`, which runs under
  // the workspace's own key and sees that workspace's accounts only.
  const accountId = event.account.accountId;
  if (!accountId) return { status: 'unmatched', event: event.event, matched: 0 };
  const rows = allRows.filter((r) => r.meta?.accountId === accountId);
  if (rows.length === 0) return { status: 'unmatched', event: event.event, matched: 0 };
  const next =
    event.event === 'social_account_connected'
      ? ('connected' as const)
      : event.event === 'social_account_reauth_required'
        ? ('needs_reauth' as const)
        : event.event === 'social_account_disconnected'
          ? ('revoked' as const)
          : null;
  if (!next) return { status: 'ignored', event: event.event, matched: rows.length };
  let changed = 0;
  for (const row of rows) {
    const ctx = await webhookCtx(row.workspaceId, now);
    // Reconnecting a revoked account is confirmed by a sync with the workspace's own key.
    if (next === 'connected' && row.status !== 'needs_reauth') continue;
    if (row.status === next) continue;
    const dropProof = next === 'revoked';
    const { directPublish: _d, scheduling: _s, ...rest } = row.capabilities ?? {};
    await ctx.db(async (tx) => {
      await tx
        .update(connectedAccounts)
        .set({
          status: next,
          capabilities: dropProof ? rest : row.capabilities,
          permittedScope: dropProof ? ['export'] : row.permittedScope,
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(and(eq(connectedAccounts.workspaceId, row.workspaceId), eq(connectedAccounts.id, row.id), eq(connectedAccounts.status, row.status)));
      await logActivity(ctx, {
        workflow: 'distribution',
        action: `account.${next}`,
        summary:
          next === 'needs_reauth'
            ? `${row.label} must be reconnected (reported by Upload-Post). Nothing is posted to it until then.`
            : next === 'revoked'
              ? `${row.label} was disconnected (reported by Upload-Post). Direct publishing to it is off.`
              : `${row.label} is connected again (reported by Upload-Post).`,
        subjectType: 'connected_account',
        subjectId: row.id,
        detail: { reason: event.account?.reason ?? null },
      });
    });
    changed++;
  }
  return { status: changed > 0 ? 'updated' : 'unchanged', event: event.event, matched: rows.length };
}

async function metricsEvent(event: WebhookEvent, deliveryId: string, now: Date): Promise<WebhookResult> {
  const postId = event.metrics?.postId;
  if (!postId || !event.platform) return { status: 'unmatched', event: event.event, matched: 0 };
  const matches = await withSystem((tx) =>
    tx
      .select({ id: publications.id, workspaceId: publications.workspaceId })
      .from(publications)
      .where(and(eq(publications.platformPostId, postId), sql`${publications.channel} = ${event.platform}`, eq(publications.isAccessTest, false)))
      .limit(5),
  );
  if (matches.length === 0) return { status: 'unmatched', event: event.event, matched: 0 };
  let stored = 0;
  for (const match of matches) {
    const ctx = await webhookCtx(match.workspaceId, now);
    const created = await recordWebhookMetrics(ctx, match.id, {
      deliveryId,
      checkpoint: event.metrics!.checkpoint,
      postId,
      platform: event.platform,
      views: event.metrics!.views,
      likes: event.metrics!.likes,
      comments: event.metrics!.comments,
      shares: event.metrics!.shares,
    });
    if (created) stored++;
  }
  return { status: stored > 0 ? 'updated' : 'duplicate', event: event.event, matched: matches.length };
}
