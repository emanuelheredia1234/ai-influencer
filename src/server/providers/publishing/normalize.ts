/**
 * Normalisation of Upload-Post results. Four sources name the same things differently:
 *
 * | Meaning    | Upload `results[platform]`                 | Status `results[]` row | History row         | Webhook `result`     |
 * |------------|--------------------------------------------|------------------------|---------------------|----------------------|
 * | platform   | object key                                 | `platform`             | `platform`          | top-level `platform` |
 * | post URL   | `url`                                      | `post_url`             | `post_url`          | `url`                |
 * | post id    | post_id / video_id / publish_id / container_id | `platform_post_id` | `platform_post_id`  | post_id / publish_id |
 * | error text | `error`                                    | error_message / error / message (unverified) | `error_message` | `error` |
 * | error code | `error_code`                               | `error_code`           | `error_code`        | `error_code`         |
 *
 * "completed" is not "published": every platform row carries its own outcome.
 */
import { z } from 'zod';
import { httpUrlOrNull, sanitizeCode, sanitizeMessage, sanitizeRaw } from './sanitize';
import type { OverallStatus, PlatformOutcome, PlatformState, RetryAdvice, UploadStatus } from './types';

/* ───────────── retry advice from the research's error-code action table ───────────── */

const NEVER = new Set([
  'account_reauth_required',
  'account_permission_denied',
  'profile_platform_mapping_invalid',
  'account_checkpoint_required',
  'account_blocked',
  'account_pending_deletion',
  'profile_not_found',
  'profile_blocked_by_plan',
  'config_target_missing',
  'content_rejected',
  'content_duplicate',
  'media_invalid_format',
  'invalid_video_file',
  'tiktok_media_rejected',
  'media_limits',
  'tiktok_privacy_unavailable',
  'media_download_failed',
  'monthly_limit_reached',
  'commercial_disclosure_privacy_conflict',
]);

const SAFE = new Set([
  'account_restricted',
  'daily_cap_reached',
  'instagram_publishing_limit_reached',
  'youtube_channel_daily_limit',
  'youtube_api_quota_exceeded',
  'reached_active_user_cap',
  'cost_cap_reached',
  'x_daily_budget_reached',
  'platform_rate_limited',
  'platform_unavailable',
  'platform_integration_paused',
  'tiktok_publish_failed',
  'pinterest_processing_timeout',
]);

/** `upload_interrupted`, `x_unknown_outcome`, `unknown_error` and any code we do not know: the post may exist. */
export function retryAdviceFor(errorCode: string | undefined): RetryAdvice {
  if (!errorCode) return 'after_reconcile';
  const code = errorCode.toLowerCase();
  if (NEVER.has(code)) return 'never';
  if (SAFE.has(code)) return 'safe';
  return 'after_reconcile';
}

/* ───────────── one platform row, any source ───────────── */

const rowSchema = z.looseObject({
  platform: z.string().optional(),
  success: z.boolean().nullable().optional(),
  status: z.string().nullable().optional(),
  url: z.unknown().optional(),
  post_url: z.unknown().optional(),
  platform_post_id: z.union([z.string(), z.array(z.unknown())]).nullable().optional(),
  post_id: z.unknown().optional(),
  video_id: z.unknown().optional(),
  publish_id: z.unknown().optional(),
  container_id: z.unknown().optional(),
  error: z.unknown().optional(),
  error_message: z.unknown().optional(),
  message: z.unknown().optional(),
  error_code: z.unknown().optional(),
  skip_reason: z.unknown().optional(),
  skipped: z.boolean().nullable().optional(),
  warnings: z.unknown().optional(),
  fallback_to_inbox: z.boolean().nullable().optional(),
  retried_in: z
    .looseObject({ request_id: z.string().optional(), success: z.boolean().nullable().optional(), post_url: z.unknown().optional() })
    .nullable()
    .optional(),
});

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300);
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (Array.isArray(value)) {
      const found = firstString(...value);
      if (found) return found;
    }
  }
  return null;
}

function warningsOf(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return list.map(sanitizeMessage).filter((w): w is string => Boolean(w)).slice(0, 20);
}

const PENDING_ROW = new Set(['queued', 'processing', 'pending', 'in_progress']);
const FAILED_ROW = new Set(['failed', 'retryable', 'skipped']);

export function normalizePlatformRow(platformHint: string | undefined, input: unknown): PlatformOutcome {
  const parsed = rowSchema.safeParse(input);
  const platform = (parsed.success ? parsed.data.platform : undefined) ?? platformHint ?? 'unknown';
  if (!parsed.success) {
    return { platform, state: 'unknown', postUrl: null, postId: null, retry: 'after_reconcile', warnings: [], postIdPending: false };
  }
  const row = parsed.data;
  const postUrl = httpUrlOrNull(row.post_url) ?? httpUrlOrNull(row.url);
  const postId = firstString(row.platform_post_id, row.post_id, row.video_id, row.publish_id, row.container_id);
  const errorCode = sanitizeCode(row.error_code) ?? (row.skipped ? sanitizeCode(row.skip_reason) : undefined);
  const rowStatus = row.status?.toLowerCase() ?? '';
  const inbox = row.fallback_to_inbox === true || (postId?.startsWith('v_inbox_file') ?? false);

  let state: PlatformState;
  if (row.retried_in?.success === true) state = 'published';
  else if (PENDING_ROW.has(rowStatus) && row.success !== false) state = 'pending';
  else if (row.success === true) state = inbox ? 'in_inbox' : 'published';
  else if (row.success === false || row.skipped === true || FAILED_ROW.has(rowStatus)) state = 'failed';
  else state = 'unknown';

  const outcome: PlatformOutcome = {
    platform,
    state,
    postUrl: state === 'published' && row.retried_in?.success === true ? (httpUrlOrNull(row.retried_in.post_url) ?? postUrl) : postUrl,
    postId,
    retry: state === 'failed' ? retryAdviceFor(errorCode) : state === 'unknown' ? 'after_reconcile' : 'never',
    warnings: warningsOf(row.warnings),
    postIdPending: false,
  };
  outcome.postIdPending = state === 'published' && outcome.postUrl === null;
  if (row.retried_in?.success === true && row.retried_in.request_id) outcome.retriedIn = row.retried_in.request_id;
  if (errorCode && state !== 'published' && state !== 'in_inbox') outcome.errorCode = errorCode;
  if (state === 'failed' || state === 'unknown') {
    const message = sanitizeMessage(row.error_message) ?? sanitizeMessage(row.error) ?? (row.success === false ? sanitizeMessage(row.message) : undefined);
    if (message) outcome.errorMessage = message;
  }
  return outcome;
}

/** `results` as an object keyed by platform (upload response) or an array of rows (status response). */
export function normalizeResults(results: unknown): PlatformOutcome[] {
  if (Array.isArray(results)) return results.map((row) => normalizePlatformRow(undefined, row));
  if (results && typeof results === 'object') {
    return Object.entries(results as Record<string, unknown>).map(([platform, row]) => normalizePlatformRow(platform, row));
  }
  return [];
}

/* ───────────── whole status ───────────── */

export function overallFrom(providerStatus: string, byJob: boolean): OverallStatus {
  switch (providerStatus.toLowerCase()) {
    case 'pending':
    case 'queued':
      return byJob ? 'scheduled' : 'pending';
    case 'processing':
    case 'in_progress':
      return 'in_progress';
    case 'completed':
    case 'failed':
    case 'retryable':
      return 'completed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      // Team-approval states and anything new: not terminal, keep a time budget.
      return 'unknown';
  }
}

export const statusBodySchema = z.looseObject({
  request_id: z.string().nullable().optional(),
  job_id: z.string().nullable().optional(),
  external_id: z.string().nullable().optional(),
  status: z.string().optional(),
  results: z.unknown().optional(),
});

/** Top-level statuses after which Upload-Post stops working on the request (research §4.1). */
const TERMINAL_STATUS = new Set(['completed', 'failed', 'retryable']);

/**
 * Under a terminal top-level status a row that still says queued or processing will never move
 * (a "failed" request is one where a platform never reported within an hour). The post may or
 * may not exist on the platform, so the row becomes unknown and must be reconciled first.
 */
export function settleStalledRows(rows: PlatformOutcome[], providerStatus: string): PlatformOutcome[] {
  if (!TERMINAL_STATUS.has(providerStatus.toLowerCase())) return rows;
  return rows.map((row) =>
    row.state === 'pending'
      ? {
          ...row,
          state: 'unknown',
          retry: 'after_reconcile',
          errorMessage: row.errorMessage ?? 'Upload-Post stopped before this platform reported a result; the post may or may not exist.',
        }
      : row,
  );
}

export function normalizeStatusBody(body: unknown, ref: { requestId?: string; jobId?: string }): UploadStatus {
  const parsed = statusBodySchema.safeParse(body);
  const data = parsed.success ? parsed.data : {};
  const providerStatus = (data as { status?: string }).status ?? 'unknown';
  const requestId = (data as { request_id?: string | null }).request_id ?? ref.requestId ?? '';
  const jobId = (data as { job_id?: string | null }).job_id ?? ref.jobId;
  return {
    requestId,
    ...(jobId ? { jobId } : {}),
    externalId: (data as { external_id?: string | null }).external_id ?? null,
    overall: overallFrom(providerStatus, Boolean(ref.jobId)),
    providerStatus,
    perPlatform: settleStalledRows(normalizeResults((data as { results?: unknown }).results), providerStatus),
    raw: sanitizeRaw(body),
  };
}

const STATE_RANK: Record<PlatformState, number> = { published: 4, in_inbox: 3, pending: 2, unknown: 1, failed: 0 };

/**
 * Merge outcomes of several requests for one publication (an original and its provider
 * retries, or history rows). Per platform the strongest evidence wins: a post that exists
 * anywhere means the platform is published, whatever an earlier failure said.
 */
export function mergeOutcomes(rows: PlatformOutcome[]): PlatformOutcome[] {
  const byPlatform = new Map<string, PlatformOutcome>();
  for (const row of rows) {
    const seen = byPlatform.get(row.platform);
    if (!seen || STATE_RANK[row.state] > STATE_RANK[seen.state]) byPlatform.set(row.platform, row);
  }
  return [...byPlatform.values()];
}
