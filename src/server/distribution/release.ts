/**
 * Sending, following and reconciling publications (REQUIREMENTS D3, F5, release 04).
 *
 * Never double post:
 * 1. The publication row carries its `idempotencyKey` (a UUID) from creation. Every send uses it
 *    as Upload-Post's `request_id` and `Idempotency-Key`; `external_id` is the publication id.
 * 2. Before the provider is called the row moves to `publishing` in its own transaction. A job
 *    that starts and finds `publishing` (a crash, a lost lease, a retried job) does not send:
 *    it looks the post up instead.
 * 3. A timeout or a lost connection after sending (`PublishingError.outcomeUnknown`) is never
 *    retried. `publication.reconcile` asks by request id, then by external id; found → follow
 *    it; still not found after the configured attempts → `unclear`, held, and a REVIEW item
 *    for a person. Nothing is ever re-sent automatically.
 */
import { and, count, eq, gte, sql } from 'drizzle-orm';
import { connectedAccounts, platformMetrics } from '@/db/schema';
import type { AccountCapabilities } from '@/db/types';
import { BlockedError, NotFoundError, errorMessage } from '@/lib/errors';
import { HOUR, MINUTE } from '@/lib/time';
import {
  activeHolds,
  actorLabel,
  assertNotPaused,
  enqueueJob,
  getPauseState,
  getValidApproval,
  logActivity,
  placeHold,
  releaseHolds,
  requireRole,
  readAsset,
  resolveAttention,
  setDependencies,
  upsertAttention,
  type Ctx,
  type Job,
  type JobOutcome,
} from '@/server/core';
import { getRender } from '@/server/creative';
import { recheckBeforeRelease } from '@/server/evidence';
import {
  PublishingError,
  buildUploadPlan,
  httpUrlOrNull,
  sanitizeMessage,
  type PlatformOutcome,
  type PublishPlatform,
  type UploadStatus,
  type UploadVideoRequest,
} from '@/server/providers/publishing';
import { getAccountRow } from './accounts';
import { publishingProviderFor } from './provider';
import {
  assertCanPostTo,
  holdStale,
  loadPublication,
  mergeProviderResult,
  modeWords,
  patchPublication,
  productIdOf,
  requirePublication,
  staleRenderReason,
  UNCLEAR_STATUSES,
} from './publications';
import { CHANNEL_LABEL, PUBLICATION_SUBJECT, brandedContentFor, isPublishPlatform, type ConnectedAccount, type Publication } from './types';

/** How long and how often an unknown outcome is looked up before a person is asked (F5). */
export const RECONCILE_POLICY = {
  /** Delay before lookup n (1-based). After the last one fails, the publication is unclear. */
  delaysMs: [30_000, 2 * MINUTE, 10 * MINUTE] as const,
};
/**
 * A post scheduled at Upload-Post waits there, outside the studio's job queue: a pause (W3) or a
 * hold (E4, Q4) placed after the handover would not reach it. `publication.guard` runs this long
 * before the post time (Upload-Post refuses cancels in the last minute) and cancels the scheduled
 * job when the workspace is paused, the post is held, or the pre-release recheck finds a change.
 * It is an essential job, so a pause does not stop it.
 */
export const GUARD_POLICY = { leadMs: 10 * MINUTE, retryMs: MINUTE };
/** Category (essential) and workflow come from core JOB_TYPES. */
export const GUARD_JOB = { type: 'publication.guard' } as const;
/** Status polling: first look shortly after the provider accepted, then every interval. */
export const POLL_POLICY = { firstMs: 10_000, intervalMs: 15_000, maxPolls: 60, latePostIdMs: 30 * MINUTE, maxLatePolls: 6 };
/** Metrics checkpoints after a post goes live (research §6). */
export const METRIC_CHECKPOINTS: { key: string; afterMs: number }[] = [
  { key: '1h', afterMs: HOUR },
  { key: '24h', afterMs: 24 * HOUR },
  { key: '7d', afterMs: 7 * 24 * HOUR },
  { key: '30d', afterMs: 30 * 24 * HOUR },
];

/* ───────────── scheduling follow-up jobs ───────────── */

async function schedulePoll(ctx: Ctx, pub: Publication, delayMs: number): Promise<void> {
  await ctx.db(async () => {
    const fresh = (await loadPublication(ctx, pub.id, { lock: true })) ?? pub;
    const seq = Number(fresh.providerResult.pollSeq ?? 0) + 1;
    await mergeProviderResult(ctx, pub.id, { pollSeq: seq });
    await enqueueJob(ctx, {
      type: 'publication.poll',
      taskKey: `publication.poll:${pub.id}:${seq}`,
      payload: { publicationId: pub.id, campaignId: pub.campaignId },
      subject: { type: PUBLICATION_SUBJECT, id: pub.id },
      runAt: new Date(ctx.now().getTime() + delayMs),
      maxAttempts: 5,
    });
  });
}

/** Queue lookup number `attempt` of a publication whose outcome is not known yet. */
export async function scheduleReconcile(ctx: Ctx, pub: Publication, attempt: number, reason: string): Promise<void> {
  const delay = RECONCILE_POLICY.delaysMs[Math.min(attempt, RECONCILE_POLICY.delaysMs.length) - 1] ?? RECONCILE_POLICY.delaysMs[0];
  await ctx.db(async () => {
    const fresh = (await loadPublication(ctx, pub.id, { lock: true })) ?? pub;
    const seq = Number(fresh.providerResult.reconcileSeq ?? 0) + 1;
    await mergeProviderResult(ctx, pub.id, { reconcileSeq: seq });
    await enqueueJob(ctx, {
      type: 'publication.reconcile',
      taskKey: `publication.reconcile:${pub.id}:${seq}`,
      payload: { publicationId: pub.id, campaignId: pub.campaignId, attempt, reason },
      subject: { type: PUBLICATION_SUBJECT, id: pub.id },
      runAt: new Date(ctx.now().getTime() + delay),
      maxAttempts: 5,
    });
  });
}

/* ───────────── the upload request ───────────── */

function optionsOf(pub: Publication, platform: PublishPlatform): Record<string, unknown> {
  const all = pub.platformOptions as Record<string, Record<string, unknown> | undefined>;
  return all[platform] ?? {};
}

export function uploadRequestOf(
  pub: Publication,
  account: ConnectedAccount,
  video: UploadVideoRequest['video'],
  timezone: string,
): UploadVideoRequest {
  const platform = account.platform as PublishPlatform;
  const o = optionsOf(pub, platform);
  const perPlatform: UploadVideoRequest['perPlatform'] = {};
  if (platform === 'tiktok') perPlatform.tiktok = { title: pub.postText || pub.title, ...o };
  if (platform === 'instagram') perPlatform.instagram = { caption: pub.postText || pub.title, ...o };
  if (platform === 'youtube') perPlatform.youtube = { title: pub.title.slice(0, 100), description: pub.postText || undefined, ...o };
  return {
    profile: account.externalRef ?? '',
    platforms: [platform],
    video,
    title: pub.title,
    description: pub.postText || undefined,
    requestId: pub.idempotencyKey,
    externalId: pub.id,
    ...(pub.mode === 'scheduled' && pub.scheduledAt && !pub.isAccessTest ? { scheduledAt: pub.scheduledAt, timezone } : {}),
    isAiGenerated: pub.disclosure.aiGenerated,
    brandedContent: brandedContentFor(pub.disclosure.commercial),
    accessTest: pub.isAccessTest,
    perPlatform,
  };
}

/* ───────────── publication.release ───────────── */

async function holdForRelease(ctx: Ctx, pub: Publication, code: string, reason: string, detail: Record<string, unknown> = {}): Promise<JobOutcome> {
  await ctx.db(async () => {
    // Back to approved first, so releasing the hold returns it to a state a person can release again.
    await patchPublication(ctx, pub.id, { status: 'approved' }, { status: 'queued' });
    await placeHold(ctx, { subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, reasonCode: code, reason, detail, workflow: 'distribution' });
  });
  return { status: 'held', reason };
}

export async function handleRelease(job: Job, ctx: Ctx, signal?: AbortSignal): Promise<JobOutcome> {
  const id = String(job.payload.publicationId ?? '');
  const pub = await loadPublication(ctx, id);
  if (!pub) return { status: 'failed', error: 'The publication no longer exists.' };
  if (pub.status === 'publishing') {
    // An earlier run may have reached the provider (crash, lost lease, retried job): look, never re-send.
    if (!pub.providerRequestId) await scheduleReconcile(ctx, pub, 1, 'An earlier release attempt did not finish.');
    return { status: 'succeeded', result: { skipped: 'already_sending' } };
  }
  if (pub.status !== 'queued') return { status: 'succeeded', result: { skipped: pub.status } };

  try {
    await assertNotPaused(ctx, 'marketing');
  } catch (error) {
    return holdForRelease(ctx, pub, 'paused', errorMessage(error));
  }

  const account = pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null;
  if (!account) return { status: 'failed', error: 'The account of this publication no longer exists.' };
  if (!pub.isAccessTest) {
    if (!(await getValidApproval(ctx, PUBLICATION_SUBJECT, pub.id, pub.contentHash))) {
      return holdForRelease(ctx, pub, 'approval_missing', 'The approval no longer covers this version.');
    }
    try {
      assertCanPostTo(account, pub.channel, pub.mode === 'scheduled' ? 'scheduled' : 'direct');
    } catch (error) {
      return holdForRelease(ctx, pub, 'access_not_proven', errorMessage(error));
    }
    if (pub.mode === 'scheduled' && (!pub.scheduledAt || pub.scheduledAt.getTime() < ctx.now().getTime() + 90_000)) {
      return holdForRelease(ctx, pub, 'schedule_passed', 'The scheduled time passed before the post could be handed over. Choose a new time.');
    }
    // E4: check the destination and sources again right before release; a material change holds.
    const productId = await productIdOf(ctx, pub);
    if (productId) {
      const recheck = await recheckBeforeRelease(ctx, { productId, signal });
      if (!recheck.ok) {
        return holdForRelease(ctx, pub, 'release_recheck', `Checked before release: ${recheck.changes.map((c) => c.message).join(' ')}`, {
          changes: recheck.changes,
        });
      }
    }
    const stale = await staleRenderReason(ctx, pub);
    if (stale) {
      await patchPublication(ctx, pub.id, { status: 'approved' }, { status: 'queued' });
      await holdStale(ctx, pub, stale);
      return { status: 'held', reason: stale };
    }
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.budget_checked',
      summary: 'Posting through Upload-Post has no per-post charge in the studio budget; nothing was reserved.',
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { costMinor: 0 },
      campaignId: pub.campaignId,
    });
  }

  const render = await getRender(ctx, pub.renderId);
  if (!render?.videoAssetId) return { status: 'failed', error: 'The video of this publication is missing.' };
  const { asset, bytes } = await readAsset(ctx, render.videoAssetId, { purpose: 'publication.release' });
  const request = uploadRequestOf(pub, account, { bytes: new Uint8Array(bytes), filename: `${pub.id}.mp4`, mime: asset.mime || 'video/mp4' }, ctx.workspace.settings.timezone);

  // Step 2 of never-double-post: claim the send in its own committed transaction.
  const claimed = await ctx.db(async () => {
    const row = await patchPublication(
      ctx,
      pub.id,
      { status: 'publishing', attempts: pub.attempts + 1, submittedAt: pub.submittedAt ?? ctx.now(), lastError: null },
      { status: 'queued' },
    );
    if (row) {
      await logActivity(ctx, {
        workflow: 'distribution',
        action: 'publication.sending',
        summary: `Sending ${modeWords(pub).toLowerCase()} to ${account.label} (request ${pub.idempotencyKey.slice(0, 8)}…).`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        detail: { requestId: pub.idempotencyKey, attempt: row.attempts },
        campaignId: pub.campaignId,
      });
    }
    return row;
  });
  if (!claimed) return { status: 'succeeded', result: { skipped: 'changed' } };

  const provider = await publishingProviderFor(ctx);
  try {
    const accepted = await provider.uploadVideo(request);
    const updated = await ctx.db(async () => {
      const row = await mergeProviderResult(
        ctx,
        pub.id,
        {
          sent: true,
          provider: provider.id,
          notes: accepted.notes.map((n) => sanitizeMessage(n) ?? '').filter(Boolean),
          idempotentReplay: accepted.idempotentReplay,
          acceptedState: accepted.state,
          outcomeUnknown: false,
        },
        {
          providerRequestId: accepted.requestId,
          providerJobId: accepted.jobId,
          ...(accepted.state === 'scheduled' ? { status: 'scheduled' as const } : {}),
        },
      );
      await logActivity(ctx, {
        workflow: 'distribution',
        action: accepted.state === 'scheduled' ? 'publication.scheduled' : 'publication.accepted',
        summary:
          accepted.state === 'scheduled'
            ? `Upload-Post scheduled the post${accepted.scheduledAt ? ` for ${accepted.scheduledAt.toISOString()}` : ''}. It can be cancelled until shortly before then.`
            : `Upload-Post accepted the upload${accepted.idempotentReplay ? ' (it already had this request: no second post)' : ''}. Waiting for ${CHANNEL_LABEL[pub.channel]}.`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        detail: { requestId: accepted.requestId, jobId: accepted.jobId, replay: accepted.idempotentReplay },
        campaignId: pub.campaignId,
      });
      return row!;
    });
    if (accepted.state === 'scheduled' && pub.scheduledAt && !pub.isAccessTest) await scheduleGuard(ctx, updated, pub.scheduledAt);
    if (accepted.status) {
      await applyStatus(ctx, updated, accepted.status, 'upload');
    } else if (accepted.state === 'scheduled' && pub.scheduledAt) {
      await schedulePoll(ctx, updated, Math.max(POLL_POLICY.firstMs, pub.scheduledAt.getTime() - ctx.now().getTime() + MINUTE));
    } else {
      await schedulePoll(ctx, updated, POLL_POLICY.firstMs);
    }
    return { status: 'succeeded', result: { requestId: accepted.requestId, state: accepted.state } };
  } catch (error) {
    return handleSendError(ctx, pub, error);
  }
}

async function handleSendError(ctx: Ctx, pub: Publication, error: unknown): Promise<JobOutcome> {
  const err = error instanceof PublishingError ? error : null;
  const message = sanitizeMessage(err?.message ?? errorMessage(error)) ?? 'The provider call failed.';
  if (!err || err.outcomeUnknown) {
    // The post may exist. Never retry the send: look it up (F5).
    await ctx.db(async () => {
      const row = await mergeProviderResult(ctx, pub.id, { sent: true, outcomeUnknown: true, outcomeUnknownAt: ctx.now().toISOString() }, { lastError: message });
      await logActivity(ctx, {
        workflow: 'distribution',
        action: 'publication.outcome_unknown',
        summary: `Upload-Post did not answer after the video was sent (${message}). The studio looks for the post before doing anything else; it will not send it again.`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        detail: { reason: err?.reason ?? 'unexpected' },
        campaignId: pub.campaignId,
      });
      await scheduleReconcile(ctx, row!, 1, 'outcome_unknown');
    });
    return { status: 'succeeded', result: { outcomeUnknown: true } };
  }
  if (err.reason === 'idempotency_in_progress' || err.reason === 'rate_limited' || err.reason === 'network') {
    // Nothing was created (or the same key is still being processed): the same request id is safe to send again.
    await patchPublication(ctx, pub.id, { status: 'queued', lastError: message }, { status: 'publishing' });
    const delayMs = err.reason === 'idempotency_in_progress' ? 5_000 : Math.max(30_000, (err.retryAfterSeconds ?? 0) * 1000);
    return { status: 'retry', error: message, delayMs };
  }
  // A refusal the provider stated plainly: nothing was posted. A person decides what to change.
  await ctx.db(async () => {
    await patchPublication(ctx, pub.id, { status: 'failed', lastError: message }, { status: 'publishing' });
    await mergeProviderResult(ctx, pub.id, { refusal: { reason: err.reason, code: err.providerCode ?? null } });
    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
    if (pub.isAccessTest) {
      await recordAccessTest(ctx, pub, { ok: false, note: `Upload-Post refused the test: ${message}` });
    } else {
      await raiseFailure(ctx, pub, message);
    }
  });
  return { status: 'succeeded', result: { refused: err.reason } };
}

async function raiseFailure(ctx: Ctx, pub: Publication, message: string): Promise<void> {
  await upsertAttention(ctx, {
    kind: 'held',
    code: 'publication_failed',
    title: `${CHANNEL_LABEL[pub.channel]} post failed`,
    body: `${message} Nothing was posted on this platform. Fix the cause and prepare a new publication.`,
    actionLabel: 'Open publication',
    actionHref: `/app/publish/${pub.id}`,
    dedupeKey: `publication_failed:${pub.id}`,
    subjectType: PUBLICATION_SUBJECT,
    subjectId: pub.id,
    campaignId: pub.campaignId,
  });
  await logActivity(ctx, {
    workflow: 'distribution',
    action: 'publication.failed',
    summary: `${CHANNEL_LABEL[pub.channel]} post failed: ${message}`,
    subjectType: PUBLICATION_SUBJECT,
    subjectId: pub.id,
    campaignId: pub.campaignId,
  });
}

/* ───────────── applying a provider status ───────────── */

function platformRow(pub: Publication, status: UploadStatus): PlatformOutcome | null {
  return status.perPlatform.find((r) => r.platform === pub.channel) ?? null;
}

function storedRow(row: PlatformOutcome): Record<string, unknown> {
  return {
    platform: row.platform,
    state: row.state,
    postUrl: httpUrlOrNull(row.postUrl),
    postId: row.postId,
    errorCode: row.errorCode ?? null,
    errorMessage: sanitizeMessage(row.errorMessage) ?? null,
    retry: row.retry,
    warnings: row.warnings.map((w) => sanitizeMessage(w) ?? '').filter(Boolean).slice(0, 5),
    postIdPending: row.postIdPending,
  };
}

/**
 * Move a publication to what the provider reports (poll, reconcile, webhook). `completed` is not
 * `published`: the publication's own platform row decides.
 */
export async function applyStatus(ctx: Ctx, pubIn: Publication, status: UploadStatus, source: 'upload' | 'poll' | 'reconcile' | 'webhook'): Promise<Publication> {
  let pub = (await loadPublication(ctx, pubIn.id)) ?? pubIn;
  const row = platformRow(pub, status);
  const base = { overall: status.overall, lastCheckedAt: ctx.now().toISOString(), lastSource: source, ...(row ? { platform: storedRow(row) } : {}) };
  const ids = {
    providerRequestId: pub.providerRequestId ?? status.requestId,
    providerJobId: pub.providerJobId ?? status.jobId ?? null,
  };

  if (status.overall === 'cancelled') {
    return ctx.db(async () => {
      const updated = await mergeProviderResult(ctx, pub.id, base, { ...ids, status: 'cancelled' }, { status: ['scheduled', 'publishing', 'on_hold'] });
      if (updated) {
        await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
        await logActivity(ctx, { workflow: 'distribution', action: 'publication.cancelled', summary: 'Upload-Post reports the scheduled post as cancelled.', subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, campaignId: pub.campaignId });
      }
      return updated ?? pub;
    });
  }

  if (!row || row.state === 'pending' || row.state === 'unknown') {
    const updated = (await mergeProviderResult(ctx, pub.id, base, ids)) ?? pub;
    if (status.overall === 'scheduled' && updated.status === 'publishing') await patchPublication(ctx, pub.id, { status: 'scheduled' }, { status: 'publishing' });
    if (status.overall !== 'scheduled' && updated.status === 'scheduled') await patchPublication(ctx, pub.id, { status: 'publishing' }, { status: 'scheduled' });
    const polls = Number(updated.providerResult.pollSeq ?? 0);
    if (polls >= POLL_POLICY.maxPolls) {
      await upsertAttention(ctx, {
        kind: 'review',
        code: 'publication_slow',
        title: `${CHANNEL_LABEL[pub.channel]} post still processing`,
        body: 'Upload-Post has not reported a result yet. The studio stopped asking; use “Check now” on the publication.',
        actionLabel: 'Open publication',
        actionHref: `/app/publish/${pub.id}`,
        dedupeKey: `publication_slow:${pub.id}`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        campaignId: pub.campaignId,
      });
      return updated;
    }
    const wait =
      status.overall === 'scheduled' && pub.scheduledAt
        ? Math.max(POLL_POLICY.intervalMs, pub.scheduledAt.getTime() - ctx.now().getTime() + MINUTE)
        : POLL_POLICY.intervalMs;
    await schedulePoll(ctx, updated, wait);
    return updated;
  }

  // Outcome unknown (e.g. `upload_interrupted`): the post may exist. Never treat it as a refusal
  // and never re-send; hold it for a person like any unclear outcome (F5, research §4.3).
  if (row.state === 'failed' && row.retry === 'after_reconcile' && !pub.isAccessTest) {
    if (pub.providerResult.unclear && !pub.providerResult.unclearResolved) return (await mergeProviderResult(ctx, pub.id, base, ids)) ?? pub;
    const message = sanitizeMessage(row.errorMessage) ?? row.errorCode ?? 'The upload was interrupted.';
    await markUnclear(ctx, pub, 0, { base, ids, providerMessage: message });
    return (await loadPublication(ctx, pub.id)) ?? pub;
  }

  // A final answer settles an unclear outcome: the provider found the post after all (F5).
  if (pub.providerResult.unclear && !pub.providerResult.unclearResolved) {
    await settleUnclear(ctx, pub, row.state);
    pub = (await loadPublication(ctx, pub.id)) ?? pub;
  }
  if (pub.isAccessTest) return finishAccessTest(ctx, pub, row, base, ids);

  if (row.state === 'published') {
    const postUrl = httpUrlOrNull(row.postUrl);
    const updated = await ctx.db(async () => {
      const wasLive = pub.status === 'published' || pub.status === 'verified';
      const next = await mergeProviderResult(
        ctx,
        pub.id,
        base,
        {
          ...ids,
          ...(wasLive ? {} : { status: 'published' as const, publishedAt: ctx.now() }),
          platformPostId: row.postIdPending ? pub.platformPostId : (row.postId ?? pub.platformPostId),
          platformUrl: postUrl ?? pub.platformUrl,
        },
        // on_hold: the post went live while held (held after it was handed over, or unclear and
        // held). It is live, so record it; `warnLiveWhileHeld` tells a person.
        { status: ['publishing', 'scheduled', 'published', 'verified', 'unclear', 'on_hold'] },
      );
      if (!next) return pub;
      await resolveAttention(ctx, `publication_slow:${pub.id}`);
      if (!wasLive && pub.status === 'on_hold') await warnLiveWhileHeld(ctx, pub);
      if (!wasLive) {
        await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'publication.published',
          summary: `Live on ${CHANNEL_LABEL[pub.channel]}${postUrl ? '' : ' (the public link is not final yet)'}.`,
          subjectType: PUBLICATION_SUBJECT,
          subjectId: pub.id,
          detail: { postId: row.postId, postUrl, warnings: row.warnings.length },
          campaignId: pub.campaignId,
          productId: await productIdOf(ctx, pub),
        });
        for (const cp of METRIC_CHECKPOINTS) {
          await enqueueJob(ctx, {
            type: 'metrics.import',
            taskKey: `metrics.import:${pub.id}:${cp.key}`,
            payload: { publicationId: pub.id, checkpoint: cp.key, campaignId: pub.campaignId },
            subject: { type: PUBLICATION_SUBJECT, id: pub.id },
            runAt: new Date(ctx.now().getTime() + cp.afterMs),
            maxAttempts: 10,
          });
        }
      }
      return next;
    });
    const latePolls = Number(updated.providerResult.latePolls ?? 0);
    if ((row.postIdPending || !postUrl) && latePolls < POLL_POLICY.maxLatePolls) {
      await mergeProviderResult(ctx, pub.id, { latePolls: latePolls + 1 });
      await schedulePoll(ctx, (await loadPublication(ctx, pub.id)) ?? updated, POLL_POLICY.latePostIdMs);
    }
    return updated;
  }

  if (row.state === 'in_inbox') {
    // TikTok delivered a draft to the inbox (daily cap or draft mode): not live (research §3.4).
    return ctx.db(async () => {
      const updated = await mergeProviderResult(ctx, pub.id, { ...base, inInbox: true }, { ...ids, status: 'exported' }, { status: ['publishing', 'scheduled', 'unclear', 'on_hold'] });
      if (updated) {
        await upsertAttention(ctx, {
          kind: 'review',
          code: 'publication_in_inbox',
          title: 'TikTok draft waiting in the inbox',
          body: 'TikTok put the video in the account’s inbox instead of posting it. Finish the post in the TikTok app (caption, privacy and disclosure), then record its link.',
          actionLabel: 'Record the post link',
          actionHref: `/app/publish/${pub.id}`,
          dedupeKey: `publication_inbox:${pub.id}`,
          subjectType: PUBLICATION_SUBJECT,
          subjectId: pub.id,
          campaignId: pub.campaignId,
        });
        await logActivity(ctx, { workflow: 'distribution', action: 'publication.in_inbox', summary: 'TikTok delivered the video to the inbox as a draft; it is not live until the owner posts it.', subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, campaignId: pub.campaignId });
      }
      return updated ?? pub;
    });
  }

  // failed
  const message = sanitizeMessage(row.errorMessage) ?? row.errorCode ?? 'The platform rejected the post.';
  return ctx.db(async () => {
    const updated = await mergeProviderResult(ctx, pub.id, base, { ...ids, status: 'failed', lastError: message }, { status: ['publishing', 'scheduled', 'unclear', 'on_hold'] });
    if (updated) {
      await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
      const advice = row.retry === 'safe' ? ' The platform may accept it later.' : '';
      await raiseFailure(ctx, updated, `${message}${advice}`);
    }
    return updated ?? pub;
  });
}

/**
 * The provider reported a final state for a publication a person was asked about (F5): release
 * the outcome_unclear hold, close the review item and record that the provider settled it, so
 * the status can follow the post and nobody is asked to decide something already known.
 */
async function settleUnclear(ctx: Ctx, pub: Publication, state: PlatformOutcome['state']): Promise<void> {
  await ctx.db(async () => {
    const fresh = await loadPublication(ctx, pub.id, { lock: true });
    if (!fresh || !fresh.providerResult.unclear || fresh.providerResult.unclearResolved || !UNCLEAR_STATUSES.includes(fresh.status)) return;
    await releaseHolds(
      ctx,
      { subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, reasonCode: 'outcome_unclear' },
      `Upload-Post reported the post (${state.replace('_', ' ')}).`,
      { workflow: 'distribution' },
    );
    await mergeProviderResult(ctx, pub.id, { unclearResolved: { at: ctx.now().toISOString(), by: 'Upload-Post', outcome: state } });
    await resolveAttention(ctx, `publication_unclear:${pub.id}`);
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.unclear_settled',
      summary: `Upload-Post now reports the post (${state.replace('_', ' ')}). The unclear review is closed; nothing was sent again.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
      productId: await productIdOf(ctx, pub),
    });
  });
}

/** A held post went live anyway (it was already at Upload-Post and could not be stopped in time). */
async function warnLiveWhileHeld(ctx: Ctx, pub: Publication): Promise<void> {
  const held = await activeHolds(ctx, PUBLICATION_SUBJECT, pub.id);
  if (held.length === 0) return;
  await upsertAttention(ctx, {
    kind: 'review',
    code: 'publication_live_while_held',
    title: `${CHANNEL_LABEL[pub.channel]} post went live while on hold`,
    body: `The post was already scheduled at Upload-Post and went live although it is held (${held.map((h) => h.reason).join('; ')}). Check it on the account and remove it there if it must not stay up.`,
    actionLabel: 'Open publication',
    actionHref: `/app/publish/${pub.id}`,
    dedupeKey: `publication_live_while_held:${pub.id}`,
    subjectType: PUBLICATION_SUBJECT,
    subjectId: pub.id,
    campaignId: pub.campaignId,
  });
}

/* ───────────── access test (D1) ───────────── */

export interface AccessTestVerdict {
  ok: boolean;
  /**
   * Whether the test exercised the action later releases use. A TikTok inbox draft
   * (MEDIA_UPLOAD) carries no caption, privacy or disclosure settings and never tries Direct
   * Post, so it proves the connection only: direct publishing stays off (D1).
   */
  provesDirect: boolean;
  visibility: string | null;
  disclosure: string[];
  status: string;
  note: string;
}

/** Check the returned status, the visibility we asked for and the disclosure fields that went out. */
export function judgeAccessTest(pub: Publication, account: ConnectedAccount, row: PlatformOutcome, notes: string[]): AccessTestVerdict {
  const platform = account.platform as PublishPlatform;
  const plan = buildUploadPlan(uploadRequestOf(pub, account, { bytes: new Uint8Array([0]), filename: 'x.mp4', mime: 'video/mp4' }, 'UTC'));
  const field = (name: string) => plan.fields.find(([n]) => n === name)?.[1] ?? null;
  let visibility: string | null = null;
  if (platform === 'youtube' && field('privacyStatus') === 'private') visibility = 'private';
  if (platform === 'tiktok') {
    if (field('post_mode') === 'MEDIA_UPLOAD') visibility = 'draft';
    else if (field('privacy_level') === 'SELF_ONLY') visibility = 'only me';
  }
  const disclosure: string[] = [];
  const missing: string[] = [];
  const expect = (name: string, value: string) => (field(name) === value ? disclosure.push(`${name}=${value}`) : missing.push(name));
  if (pub.disclosure.aiGenerated) {
    expect('is_ai_generated', 'true');
    if (platform === 'youtube') expect('containsSyntheticMedia', 'true');
    if (platform === 'tiktok' && visibility !== 'draft') expect('is_aigc', 'true');
  }
  const branded = brandedContentFor(pub.disclosure.commercial);
  if (platform === 'tiktok' && branded === 'own_brand') expect('brand_organic_toggle', 'true');
  if (platform === 'tiktok' && branded === 'paid_partnership') expect('brand_content_toggle', 'true');
  if (platform === 'youtube' && branded === 'paid_partnership') expect('hasPaidProductPlacement', 'true');

  const statusOk = row.state === 'published' || (row.state === 'in_inbox' && visibility === 'draft');
  const noteSaysPrivate = notes.some((n) => /private|only me|SELF_ONLY|draft|inbox/i.test(n));
  const ok = statusOk && visibility !== null && noteSaysPrivate && missing.length === 0;
  const provesDirect = ok && visibility !== 'draft';
  const draftOnly =
    branded === 'paid_partnership'
      ? 'TikTok does not allow “only me” for a paid partnership, so Direct Post cannot be tested privately: direct publishing stays off for this account; post the export.'
      : 'Direct Post (caption, privacy and disclosure settings) was not tried, so direct publishing stays off. Run the “only me” test to enable it, or post the export.';
  const note = ok
    ? visibility === 'draft'
      ? `The draft reached the TikTok inbox, which proves the connection only. ${draftOnly}`
      : `Posted privately (${visibility}); ${CHANNEL_LABEL[platform]} returned “${row.state}”; disclosure sent: ${disclosure.join(', ') || 'none needed'}.`
    : !statusOk
      ? `${CHANNEL_LABEL[platform]} returned “${row.state}”${row.errorMessage ? `: ${sanitizeMessage(row.errorMessage)}` : ''}.`
      : visibility === null || !noteSaysPrivate
        ? 'The upload was not confirmed as private.'
        : `Disclosure fields missing: ${missing.join(', ')}.`;
  return { ok, provesDirect, visibility, disclosure, status: row.state, note };
}

export async function recordAccessTest(ctx: Ctx, pub: Publication, verdict: { ok: boolean; note: string; provesDirect?: boolean }): Promise<void> {
  if (!pub.connectedAccountId) return;
  const account = await getAccountRow(ctx, pub.connectedAccountId);
  if (!account) return;
  const at = ctx.now().toISOString();
  const proven = verdict.ok && verdict.provesDirect !== false;
  const caps: AccountCapabilities = { ...(account.capabilities ?? {}), lastTest: { at, ok: proven, note: verdict.note } };
  const requestedBy = typeof pub.providerResult.requestedBy === 'string' ? pub.providerResult.requestedBy : actorLabel(ctx);
  if (proven) {
    caps.directPublish = { provenAt: at, publicationId: pub.id, verifiedBy: requestedBy };
    caps.scheduling = { provenAt: at, publicationId: pub.id };
  }
  await ctx.db(async (tx) => {
    await tx
      .update(connectedAccounts)
      .set({
        capabilities: caps,
        permittedScope: proven ? ['export', 'publish', 'schedule'] : account.permittedScope,
        updatedAt: ctx.now(),
      })
      .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), eq(connectedAccounts.id, account.id)));
    await logActivity(ctx, {
      workflow: 'distribution',
      action: proven ? 'account.direct_publish_enabled' : verdict.ok ? 'account.access_test_draft_only' : 'account.access_test_failed',
      summary: proven
        ? `Access test passed on ${account.label}: direct publishing and scheduling are on for this account. ${verdict.note}`
        : verdict.ok
          ? `Access test on ${account.label}: ${verdict.note}`
          : `Access test failed on ${account.label}: ${verdict.note} Direct publishing stays off; use the export.`,
      subjectType: 'connected_account',
      subjectId: account.id,
      detail: { publicationId: pub.id },
    });
  });
}

async function finishAccessTest(
  ctx: Ctx,
  pub: Publication,
  row: PlatformOutcome,
  base: Record<string, unknown>,
  ids: { providerRequestId: string | null; providerJobId: string | null },
): Promise<Publication> {
  const account = pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null;
  if (!account) throw new NotFoundError('Account');
  const notes = Array.isArray(pub.providerResult.notes) ? (pub.providerResult.notes as unknown[]).filter((n): n is string => typeof n === 'string') : [];
  const verdict = judgeAccessTest(pub, account, row, notes);
  return ctx.db(async () => {
    const updated = await mergeProviderResult(
      ctx,
      pub.id,
      { ...base, accessTest: verdict },
      {
        ...ids,
        status: verdict.ok ? 'published' : 'failed',
        platformPostId: row.postId,
        platformUrl: httpUrlOrNull(row.postUrl),
        publishedAt: verdict.ok ? ctx.now() : null,
        lastError: verdict.ok ? null : verdict.note,
      },
      { status: ['publishing', 'unclear'] },
    );
    if (updated) {
      await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
      await recordAccessTest(ctx, pub, verdict);
    }
    return updated ?? pub;
  });
}

/* ───────────── publication.poll / publication.reconcile ───────────── */

const FOLLOWING: Publication['status'][] = ['publishing', 'scheduled', 'unclear', 'on_hold'];

export async function handlePoll(job: Job, ctx: Ctx): Promise<JobOutcome> {
  const pub = await loadPublication(ctx, String(job.payload.publicationId ?? ''));
  if (!pub) return { status: 'succeeded', result: { skipped: 'missing' } };
  const followLate = pub.status === 'published' && !pub.platformUrl;
  if (!followLate && !FOLLOWING.includes(pub.status)) return { status: 'succeeded', result: { skipped: pub.status } };
  if (!pub.providerResult.sent) return { status: 'succeeded', result: { skipped: 'not_sent' } };
  const provider = await publishingProviderFor(ctx);
  try {
    const status = await provider.getStatus({ requestId: pub.providerRequestId ?? pub.idempotencyKey });
    await applyStatus(ctx, pub, status, 'poll');
    return { status: 'succeeded', result: { overall: status.overall } };
  } catch (error) {
    if (error instanceof PublishingError && error.reason === 'not_found') {
      await scheduleReconcile(ctx, pub, 1, 'status_not_found');
      return { status: 'succeeded', result: { reconcile: true } };
    }
    return { status: 'retry', error: sanitizeMessage(errorMessage(error)) ?? 'Status check failed.', delayMs: 30_000 };
  }
}

export async function handleReconcile(job: Job, ctx: Ctx): Promise<JobOutcome> {
  const pub = await loadPublication(ctx, String(job.payload.publicationId ?? ''));
  if (!pub) return { status: 'succeeded', result: { skipped: 'missing' } };
  if (pub.status === 'queued' || pub.status === 'draft' || pub.status === 'awaiting_approval' || pub.status === 'approved') {
    return { status: 'succeeded', result: { skipped: 'not_sent' } };
  }
  const finished = ['failed', 'cancelled', 'verified'].includes(pub.status) || (pub.status === 'published' && pub.platformUrl) || (pub.status === 'exported' && !pub.providerResult.sent);
  if (finished) return { status: 'succeeded', result: { skipped: pub.status } };
  const attempt = Number(job.payload.attempt ?? 0);
  const provider = await publishingProviderFor(ctx);
  const lookups = Array.isArray(pub.providerResult.lookups) ? (pub.providerResult.lookups as unknown[]) : [];
  const trail = [...lookups];
  const note = async (entry: Record<string, unknown>) => {
    trail.push({ at: ctx.now().toISOString(), ...entry });
    await mergeProviderResult(ctx, pub.id, { lookups: trail.slice(-10) });
  };

  let status: UploadStatus | null = null;
  let foundBy: 'request_id' | 'external_id' = 'request_id';
  try {
    status = await provider.getStatus({ requestId: pub.providerRequestId ?? pub.idempotencyKey });
    await note({ by: 'request_id', found: true });
  } catch (error) {
    if (!(error instanceof PublishingError && error.reason === 'not_found')) {
      return { status: 'retry', error: sanitizeMessage(errorMessage(error)) ?? 'Lookup failed.', delayMs: 60_000 };
    }
    try {
      status = await provider.findByExternalId(pub.id);
      foundBy = 'external_id';
      await note({ by: 'request_id', found: false });
      await note({ by: 'external_id', found: Boolean(status) });
    } catch (inner) {
      return { status: 'retry', error: sanitizeMessage(errorMessage(inner)) ?? 'Lookup failed.', delayMs: 60_000 };
    }
  }

  if (status) {
    const updated = await ctx.db(async () => {
      const row = await mergeProviderResult(ctx, pub.id, { outcomeUnknown: false, foundBy }, {
        providerRequestId: pub.providerRequestId ?? status!.requestId,
        providerJobId: pub.providerJobId ?? status!.jobId ?? null,
      });
      if (pub.providerResult.outcomeUnknown) {
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'publication.reconciled',
          summary: 'Found the upload at Upload-Post after the unanswered call. Following it; nothing was sent again.',
          subjectType: PUBLICATION_SUBJECT,
          subjectId: pub.id,
          detail: { requestId: status!.requestId },
          campaignId: pub.campaignId,
        });
      }
      return row!;
    });
    await applyStatus(ctx, updated, status, job.payload.source === 'webhook' ? 'webhook' : 'reconcile');
    return { status: 'succeeded', result: { found: true } };
  }

  if (job.payload.source === 'webhook') return { status: 'succeeded', result: { found: false } };
  if (attempt < RECONCILE_POLICY.delaysMs.length) {
    await scheduleReconcile(ctx, pub, attempt + 1, 'not_found_yet');
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.reconcile_pending',
      summary: `Looked for the post by request id and by publication id: not found yet (lookup ${attempt} of ${RECONCILE_POLICY.delaysMs.length}). Nothing is re-sent.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
    });
    return { status: 'succeeded', result: { found: false, attempt } };
  }
  await markUnclear(ctx, pub, attempt);
  return { status: 'succeeded', result: { unclear: true } };
}

/**
 * Mark the outcome unclear and hold it for a person (F5). Either the lookups found nothing
 * (`attempts` > 0), or Upload-Post itself reported an unknown outcome such as an interrupted
 * upload (`reported`: its message, the provider result to record and the request ids).
 */
async function markUnclear(
  ctx: Ctx,
  pub: Publication,
  attempts: number,
  reported?: { providerMessage: string; base: Record<string, unknown>; ids: { providerRequestId: string | null; providerJobId: string | null } },
): Promise<void> {
  const productId = await productIdOf(ctx, pub);
  const account = pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null;
  const accountName = account ? account.label : 'the account';
  await ctx.db(async () => {
    const updated = await mergeProviderResult(
      ctx,
      pub.id,
      { ...reported?.base, unclear: { at: ctx.now().toISOString(), lookups: attempts, ...(reported ? { reported: reported.providerMessage } : {}) } },
      reported
        ? { ...reported.ids, status: 'unclear', lastError: `Outcome unclear: ${reported.providerMessage}` }
        : { status: 'unclear', lastError: 'Outcome unclear: the provider did not answer and the post was not found.' },
      { status: ['publishing', 'scheduled'] },
    );
    if (!updated) return;
    await placeHold(ctx, {
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      reasonCode: 'outcome_unclear',
      reason: 'Publication outcome unclear',
      detail: { requestId: pub.idempotencyKey, lookups: attempts },
      workflow: 'distribution',
    });
    await upsertAttention(ctx, {
      kind: 'review',
      code: 'publication_unclear',
      title: 'Publication outcome unclear',
      body: reported
        ? `Upload-Post reports that the ${CHANNEL_LABEL[pub.channel]} upload ended without a known result (${reported.providerMessage}). The post may exist. Check ${accountName} before doing anything. The studio will not send it again.`
        : `Upload-Post did not answer when the ${CHANNEL_LABEL[pub.channel]} video was sent, and neither the request id nor the publication id finds it. Check ${accountName} before doing anything. The studio will not send it again.`,
      actionLabel: 'Review publication',
      actionHref: `/app/publish/${pub.id}`,
      dedupeKey: `publication_unclear:${pub.id}`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
      productId,
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.unclear',
      summary: reported
        ? `Upload-Post reported an unknown outcome (${reported.providerMessage}). Held for a person; nothing will be re-sent.`
        : `Outcome unclear after ${attempts} lookups by request id and publication id. Held for a person; nothing will be re-sent.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
      productId,
    });
  });
}

/** "Check now": look the post up at the provider again (editor). */
export async function checkPublicationNow(ctx: Ctx, id: string): Promise<Publication> {
  requireRole(ctx, 'editor');
  const pub = await requirePublication(ctx, id);
  if (!pub.providerResult.sent) throw new BlockedError('not_sent', 'This publication has not been sent to Upload-Post.');
  const provider = await publishingProviderFor(ctx);
  try {
    const status = await provider.getStatus({ requestId: pub.providerRequestId ?? pub.idempotencyKey });
    return applyStatus(ctx, pub, status, 'reconcile');
  } catch (error) {
    if (error instanceof PublishingError && error.reason === 'not_found') {
      const found = await provider.findByExternalId(pub.id);
      if (found) return applyStatus(ctx, pub, found, 'reconcile');
      throw new BlockedError('not_found', 'Upload-Post has no record of this post by its request id or publication id.');
    }
    throw error;
  }
}

/* ───────────── scheduled posts are reversible (release 04) ───────────── */

export async function cancelScheduledPublication(ctx: Ctx, id: string): Promise<{ publication: Publication; cancelled: boolean }> {
  requireRole(ctx, 'editor');
  const pub = await requirePublication(ctx, id);
  if (pub.status === 'cancelled') return { publication: pub, cancelled: true };
  if (pub.mode !== 'scheduled') throw new BlockedError('not_scheduled', 'Only a scheduled post can be cancelled here.');
  const productId = await productIdOf(ctx, pub);

  const log = async (summary: string) =>
    logActivity(ctx, { workflow: 'distribution', action: 'publication.schedule_cancelled', summary, subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, campaignId: pub.campaignId, productId });

  if (!pub.providerResult.sent && ['draft', 'awaiting_approval', 'approved', 'queued', 'on_hold'].includes(pub.status)) {
    // Not handed over yet: cancel here. A queued release job finds it cancelled and does nothing.
    return ctx.db(async () => {
      const updated = await patchPublication(ctx, pub.id, { status: 'cancelled' }, { status: ['draft', 'awaiting_approval', 'approved', 'queued', 'on_hold'] });
      if (!updated) throw new BlockedError('too_late', 'It is being sent right now. Check its status in a moment.');
      await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
      await resolveAttention(ctx, `approval:${PUBLICATION_SUBJECT}:${pub.id}`);
      await log('Scheduled post cancelled before it was handed to Upload-Post.');
      return { publication: updated, cancelled: true };
    });
  }
  if (!waitingAtProvider(pub)) {
    throw new BlockedError('too_late', pub.status === 'published' ? 'Too late to cancel: it is already posted.' : 'Too late to cancel: it is being posted. Check its status.');
  }

  const result = await cancelAtProvider(ctx, pub);
  if (!result.cancelled) {
    await ctx.db(async () => {
      await log('Cancel refused: the scheduled post is due within a minute, running or already posted.');
      await scheduleReconcile(ctx, pub, 1, 'cancel_too_late');
    });
    throw new BlockedError('too_late', 'Too late to cancel: Upload-Post is posting it now or has posted it. The studio is checking its status.');
  }
  return ctx.db(async () => {
    const updated = await patchPublication(ctx, pub.id, { status: 'cancelled' }, { status: ['scheduled', 'on_hold'] });
    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
    await log(`Scheduled post cancelled at Upload-Post${pub.status === 'on_hold' ? ' while it was on hold' : ''}. Nothing will be posted.`);
    return { publication: updated ?? pub, cancelled: true };
  });
}

/**
 * Handed to Upload-Post as a scheduled post and still waiting there: `scheduled`, or `on_hold`
 * when a hold arrived after the handover (the hold does not reach Upload-Post by itself).
 */
export function waitingAtProvider(pub: Publication): boolean {
  if (pub.mode !== 'scheduled' || pub.isAccessTest || !pub.providerResult.sent) return false;
  if (pub.status === 'scheduled') return true;
  return pub.status === 'on_hold' && pub.providerResult.acceptedState === 'scheduled' && !pub.publishedAt && pub.providerResult.overall !== 'completed';
}

async function cancelAtProvider(ctx: Ctx, pub: Publication): Promise<{ cancelled: boolean; tooLate: boolean }> {
  const provider = await publishingProviderFor(ctx);
  let jobId = pub.providerJobId;
  if (!jobId) jobId = (await provider.getStatus({ requestId: pub.providerRequestId ?? pub.idempotencyKey })).jobId ?? null;
  if (!jobId) return { cancelled: false, tooLate: true };
  try {
    return await provider.cancelScheduled(jobId);
  } catch (error) {
    if (error instanceof PublishingError && error.reason === 'too_late') return { cancelled: false, tooLate: true };
    throw error;
  }
}

/* ───────────── publication.guard: stop a scheduled post that must not go out ───────────── */

async function scheduleGuard(ctx: Ctx, pub: Publication, scheduledAt: Date): Promise<void> {
  const runAt = new Date(Math.max(ctx.now().getTime(), scheduledAt.getTime() - GUARD_POLICY.leadMs));
  await ctx.db(async () => {
    await enqueueJob(ctx, {
      ...GUARD_JOB,
      taskKey: `publication.guard:${pub.id}:${Number(pub.providerResult.releaseSeq ?? 1)}`,
      payload: { publicationId: pub.id, campaignId: pub.campaignId },
      subject: { type: PUBLICATION_SUBJECT, id: pub.id },
      runAt,
      maxAttempts: 4,
    });
  });
}

/** Why a scheduled post must not go out now, or null when it may. */
async function guardReason(ctx: Ctx, pub: Publication, signal?: AbortSignal): Promise<{ code: string; reason: string } | null> {
  const pause = await getPauseState(ctx);
  if (pause.pausedAt) return { code: 'paused', reason: `Marketing is paused${pause.reason ? `: ${pause.reason}` : ''}.` };
  const held = await activeHolds(ctx, PUBLICATION_SUBJECT, pub.id);
  if (held.length > 0) return { code: 'held', reason: `On hold: ${held.map((h) => h.reason).join('; ')}.` };
  if (!(await getValidApproval(ctx, PUBLICATION_SUBJECT, pub.id, pub.contentHash))) return { code: 'approval_missing', reason: 'The approval no longer covers this version.' };
  // E4: the sources and price are checked again right before the post goes out.
  const productId = await productIdOf(ctx, pub);
  if (productId) {
    const recheck = await recheckBeforeRelease(ctx, { productId, signal });
    if (!recheck.ok) {
      const reason = `Checked before release: ${recheck.changes.map((c) => c.message).join(' ')}`;
      await placeHold(ctx, { subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, reasonCode: 'release_recheck', reason, detail: { changes: recheck.changes }, workflow: 'distribution' });
      return { code: 'release_recheck', reason };
    }
  }
  return null;
}

export async function handleGuard(job: Job, ctx: Ctx, signal?: AbortSignal): Promise<JobOutcome> {
  const pub = await loadPublication(ctx, String(job.payload.publicationId ?? ''));
  if (!pub) return { status: 'succeeded', result: { skipped: 'missing' } };
  if (!waitingAtProvider(pub)) return { status: 'succeeded', result: { skipped: pub.status } };
  const why = await guardReason(ctx, pub, signal);
  if (!why) return { status: 'succeeded', result: { ok: true } };

  let result: { cancelled: boolean; tooLate: boolean };
  try {
    result = await cancelAtProvider(ctx, pub);
  } catch (error) {
    return { status: 'retry', error: sanitizeMessage(errorMessage(error)) ?? 'Cancel failed.', delayMs: GUARD_POLICY.retryMs };
  }
  const productId = await productIdOf(ctx, pub);
  await ctx.db(async () => {
    if (!result.cancelled) {
      await upsertAttention(ctx, {
        kind: 'review',
        code: 'publication_not_stopped',
        title: `${CHANNEL_LABEL[pub.channel]} post could not be stopped`,
        body: `${why.reason} The post was already due at Upload-Post and could not be cancelled. Check the account and remove the post there if it went out.`,
        actionLabel: 'Open publication',
        actionHref: `/app/publish/${pub.id}`,
        dedupeKey: `publication_not_stopped:${pub.id}`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        campaignId: pub.campaignId,
        productId,
      });
      await scheduleReconcile(ctx, pub, 1, 'guard_too_late');
      return;
    }
    const updated = await mergeProviderResult(
      ctx,
      pub.id,
      { stopped: { at: ctx.now().toISOString(), code: why.code, reason: why.reason } },
      { status: 'cancelled', lastError: why.reason },
      { status: ['scheduled', 'on_hold'] },
    );
    if (!updated) return;
    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
    await upsertAttention(ctx, {
      kind: 'review',
      code: 'publication_stopped',
      title: `Scheduled ${CHANNEL_LABEL[pub.channel]} post stopped`,
      body: `${why.reason} The studio cancelled it at Upload-Post before its time, so nothing was posted. Prepare it again once this is resolved.`,
      actionLabel: 'Open publication',
      actionHref: `/app/publish/${pub.id}`,
      dedupeKey: `publication_stopped:${pub.id}`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
      productId,
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.schedule_stopped',
      summary: `Scheduled post cancelled at Upload-Post before its time: ${why.reason}`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { code: why.code },
      campaignId: pub.campaignId,
      productId,
    });
  });
  return { status: 'succeeded', result: { stopped: why.code, cancelled: result.cancelled } };
}

/* ───────────── shared ───────────── */

export async function recentApiMetricCount(ctx: Ctx, sinceMs: number): Promise<number> {
  const since = new Date(ctx.now().getTime() - sinceMs);
  const [row] = await ctx.db((tx) =>
    tx
      .select({ n: count() })
      .from(platformMetrics)
      .where(and(eq(platformMetrics.workspaceId, ctx.workspaceId), gte(platformMetrics.capturedAt, since), sql`${platformMetrics.raw}->>'source' = 'api'`)),
  );
  return Number(row?.n ?? 0);
}

export { isPublishPlatform };
