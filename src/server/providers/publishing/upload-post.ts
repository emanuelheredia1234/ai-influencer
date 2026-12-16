/**
 * Upload-Post adapter: plain `fetch`, never the npm SDK (its upload cannot send `request_id`
 * or `external_id`, which the never-double-post procedure depends on).
 *
 * - Base URL https://api.upload-post.com/api, header `Authorization: Apikey <key>`.
 * - Uploads are multipart (FormData + Blob from bytes), always `async_upload=true`, with our
 *   request id as both the `request_id` field and the `Idempotency-Key` header.
 * - Timeouts through AbortSignal. No automatic retry anywhere in this file.
 * - Every response is validated with zod; error bodies lose their `feedback` field (text
 *   addressed to AI agents, never followed) and email fields before they go anywhere.
 */
import { z } from 'zod';
import { buildUploadPlan, checkUploadRequest } from './form';
import { mergeOutcomes, normalizePlatformRow, normalizeResults, normalizeStatusBody, settleStalledRows } from './normalize';
import { sanitizeCode, sanitizeMessage, sanitizeRaw } from './sanitize';
import {
  PublishingError,
  type ConnectUrl,
  type PlatformOutcome,
  type PostMetrics,
  type Profile,
  type PublishingErrorCode,
  type PublishingProvider,
  type SocialAccount,
  type UploadAccepted,
  type UploadStatus,
  type ValidateResult,
} from './types';
import { parseProviderDate, verifyUploadPostWebhook } from './webhook';

export const UPLOAD_POST_BASE_URL = 'https://api.upload-post.com/api';
/** The hosted connect link lives a fixed 48 hours (no parameter changes it). */
export const CONNECT_URL_TTL_MS = 48 * 3_600_000;

export interface UploadPostConfig {
  apiKey: string;
  now: () => Date;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** JSON calls. Default 30 s. */
  timeoutMs?: number;
  /** Multipart upload. Default 10 min. */
  uploadTimeoutMs?: number;
  /** Shown on the hosted connect page. */
  connectPage?: { title?: string; description?: string; buttonText?: string; logoUrl?: string };
}

/* ───────────── errors ───────────── */

/** Errors that prove nothing left this machine: the request cannot have reached the provider. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_INVALID_URL', 'ERR_TLS_CERT_ALTNAME_INVALID']);

function causeCode(error: unknown): string | undefined {
  let e: unknown = error;
  for (let depth = 0; depth < 4 && e && typeof e === 'object'; depth++) {
    const rec = e as { code?: unknown; cause?: unknown };
    if (typeof rec.code === 'string') return rec.code;
    e = rec.cause;
  }
  return undefined;
}

/** Map a thrown fetch failure. `mutating` = the call could have created something. */
export function errorFromThrown(error: unknown, mutating: boolean): PublishingError {
  if (error instanceof PublishingError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new PublishingError(
      'timeout',
      mutating
        ? 'Upload-Post did not answer in time. The post may exist: look it up before sending again.'
        : 'Upload-Post did not answer in time.',
      { outcomeUnknown: mutating },
    );
  }
  const code = causeCode(error);
  const notSent = code !== undefined && NOT_SENT_CODES.has(code);
  return new PublishingError(
    'network',
    notSent ? 'Upload-Post could not be reached.' : 'The connection to Upload-Post failed.',
    { outcomeUnknown: mutating && !notSent, ...(code ? { providerCode: code } : {}) },
  );
}

function retryAfterSeconds(headers: Headers, body: Record<string, unknown>, now: Date): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter && /^\d+$/.test(retryAfter)) return Number(retryAfter);
  const reset = headers.get('x-ratelimit-reset');
  if (reset && /^\d+$/.test(reset)) return Math.max(0, Number(reset) - Math.floor(now.getTime() / 1000));
  const fromBody = body.retry_after ?? body.retry_after_seconds;
  return typeof fromBody === 'number' && fromBody >= 0 ? Math.trunc(fromBody) : undefined;
}

const QUOTA_CODES = new Set(['scheduled_posts_limit', 'monthly_limit_reached', 'daily_cap_reached', 'instagram_publishing_limit_reached']);
const PLAN_CODES = new Set(['profile_limit_reached', 'profile_blocked_by_plan']);

/**
 * Map a non-2xx response to a typed error (research §1.3, §9). Branches on the provider code,
 * then on the HTTP status; never on message text. `body` must already be sanitised.
 */
export function errorFromResponse(
  status: number,
  body: unknown,
  headers: Headers,
  opts: { mutating: boolean; path: string; now: Date },
): PublishingError {
  const rec = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const providerCode = sanitizeCode(rec.error_code ?? rec.code ?? rec.reason ?? rec.error_type);
  const code = providerCode?.toLowerCase();
  const text = sanitizeMessage(rec.message) ?? sanitizeMessage(rec.error) ?? sanitizeMessage(typeof body === 'string' ? body : undefined);
  const init = { httpStatus: status, providerCode, body, retryAfterSeconds: retryAfterSeconds(headers, rec, opts.now) };
  const make = (reason: PublishingErrorCode, fallback: string, outcomeUnknown = false) =>
    new PublishingError(reason, text ? `${fallback} Upload-Post said: ${text}` : fallback, { ...init, outcomeUnknown });

  if (status === 401) return make('auth', 'Upload-Post rejected the API key.');
  if (status === 403) {
    if (code === 'api_key_ip_not_allowed') return make('auth', 'The Upload-Post key is not allowed from this server.');
    if (code && PLAN_CODES.has(code)) return make('plan_limit', 'The Upload-Post plan does not allow this.');
    if (opts.path === '/upload') return make('platform_not_allowed', 'The Upload-Post plan does not allow posting to this platform (TikTok needs a paid plan).');
    return make('auth', 'Upload-Post refused access.');
  }
  if (status === 404) return make('not_found', 'Upload-Post has no such record.');
  if (status === 409) {
    if (code === 'idempotency_key_in_use') return make('idempotency_in_progress', 'This upload is still being accepted. Wait a few seconds and send the same request again.');
    if (code === 'scheduled_post_in_progress') return make('too_late', 'The scheduled post is already being published (or is due within a minute).');
    return make('validation', 'Upload-Post refused the request as a conflict.');
  }
  if (status === 429) {
    const isQuota = (code !== undefined && QUOTA_CODES.has(code)) || rec.usage !== undefined || rec.cap !== undefined || rec.used_last_24h !== undefined;
    return isQuota ? make('quota', 'An Upload-Post or platform posting limit is used up.') : make('rate_limited', 'Upload-Post is rate limiting requests.');
  }
  if (status === 400 || status === 413 || status === 422) {
    if (code === 'profile_not_found') return make('not_found', 'The Upload-Post profile does not exist.');
    if (rec.invalid_platforms !== undefined) return make('platform_not_allowed', 'None of the chosen platforms is connected on this profile.');
    return make('validation', 'Upload-Post refused the request.');
  }
  if (status >= 500) {
    // A write that failed on the provider's side may still have been applied (502/504 are typical
    // after the request was received). 503 with a code is a feature switched off: nothing happened.
    if (opts.mutating && !(status === 503 && providerCode)) return make('unknown_outcome', 'Upload-Post failed while handling the request. The post may exist: look it up before sending again.', true);
    return make('provider', 'Upload-Post failed.');
  }
  return make('provider', `Upload-Post answered with HTTP ${status}.`);
}

/* ───────────── response schemas ───────────── */

const meSchema = z.looseObject({
  plan: z.string(),
  api_usage: z
    .looseObject({
      used: z.number().nullable().optional(),
      limit: z.number().nullable().optional(),
      remaining: z.number().nullable().optional(),
      unlimited: z.boolean().optional(),
      resets_at: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const accountSchema = z.looseObject({
  username: z.union([z.string(), z.number()]),
  handle: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  social_images: z.string().nullable().optional(),
  reauth_required: z.boolean().nullable().optional(),
  capabilities: z.array(z.string()).nullable().optional(),
});

const profileSchema = z.looseObject({
  username: z.string(),
  display_name: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  social_accounts: z.record(z.string(), z.unknown()).nullable().optional(),
});

const uploadSchema = z.looseObject({
  request_id: z.string().nullable().optional(),
  job_id: z.string().nullable().optional(),
  scheduled_date: z.string().nullable().optional(),
  results: z.unknown().optional(),
  total_platforms: z.number().optional(),
  idempotent_replay: z.boolean().optional(),
});

const historySchema = z.looseObject({
  history: z.array(z.unknown()).default([]),
  in_progress: z.array(z.unknown()).nullable().optional(),
});

const retrySchema = z.looseObject({ request_id: z.string().min(1), job_id: z.string().nullable().optional() });

const analyticsSchema = z.looseObject({ platforms: z.record(z.string(), z.unknown()).default({}) });
const analyticsRowSchema = z.looseObject({
  success: z.boolean().nullable().optional(),
  platform_post_id: z.union([z.string(), z.number()]).nullable().optional(),
  post_url: z.unknown().optional(),
  post_metrics: z.record(z.string(), z.unknown()).nullable().optional(),
  post_metrics_error: z.unknown().optional(),
  message: z.unknown().optional(),
});

export function toProfile(raw: z.infer<typeof profileSchema>): Profile {
  const accounts: SocialAccount[] = [];
  for (const [platform, value] of Object.entries(raw.social_accounts ?? {})) {
    // Not connected = "", null or missing; connected = an object.
    const parsed = accountSchema.safeParse(value);
    if (!parsed.success) continue;
    const a = parsed.data;
    accounts.push({
      platform,
      accountId: String(a.username),
      handle: a.handle ?? null,
      displayName: a.display_name ?? null,
      avatarUrl: typeof a.social_images === 'string' && /^https:\/\//.test(a.social_images) ? a.social_images : null,
      reauthRequired: a.reauth_required === true,
      capabilities: a.capabilities ?? [],
    });
  }
  return { username: raw.username, displayName: raw.display_name ?? null, createdAt: parseProviderDate(raw.created_at), accounts };
}

function metricOf(metrics: Record<string, unknown> | null | undefined, key: string): number | null {
  const value = metrics?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/* ───────────── client ───────────── */

interface SendInit {
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: FormData;
  headers?: Record<string, string>;
  mutating: boolean;
}

export function createUploadPostProvider(config: UploadPostConfig): PublishingProvider {
  if (!config.apiKey) throw new PublishingError('auth', 'No Upload-Post API key is configured.');
  const baseUrl = (config.baseUrl ?? UPLOAD_POST_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 30_000;
  const uploadTimeoutMs = config.uploadTimeoutMs ?? 600_000;

  async function send(method: string, path: string, init: SendInit): Promise<{ status: number; body: unknown }> {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Apikey ${config.apiKey}`, Accept: 'application/json', ...init.headers };
    let body: BodyInit | undefined;
    if (init.form) body = init.form; // fetch sets the multipart boundary itself
    else if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.json);
    }
    let res: Response;
    let text: string;
    try {
      res = await doFetch(url, { method, headers, body, signal: AbortSignal.timeout(init.form ? uploadTimeoutMs : timeoutMs) });
      text = await res.text();
    } catch (error) {
      throw errorFromThrown(error, init.mutating);
    }
    let parsed: unknown = text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    } else parsed = null;
    const clean = sanitizeRaw(parsed);
    if (!res.ok) throw errorFromResponse(res.status, clean, res.headers, { mutating: init.mutating, path, now: config.now() });
    return { status: res.status, body: clean };
  }

  function parseOk<T>(schema: z.ZodType<T>, body: unknown, what: string, mutating: boolean): T {
    const result = schema.safeParse(body);
    if (!result.success) {
      // A 2xx we cannot read after a write: we do not know what happened.
      throw new PublishingError(mutating ? 'unknown_outcome' : 'provider', `Upload-Post returned an unexpected ${what}.`, { outcomeUnknown: mutating, body });
    }
    return result.data;
  }

  async function getProfile(username: string): Promise<Profile> {
    const { body } = await send('GET', `/uploadposts/users/${encodeURIComponent(username)}`, { mutating: false });
    const data = parseOk(z.looseObject({ profile: profileSchema }), body, 'profile', false);
    return toProfile(data.profile);
  }

  async function getStatus(ref: { requestId: string } | { jobId: string }): Promise<UploadStatus> {
    const query = 'requestId' in ref ? { request_id: ref.requestId } : { job_id: ref.jobId };
    const { body } = await send('GET', '/uploadposts/status', { query, mutating: false });
    return normalizeStatusBody(body, 'requestId' in ref ? { requestId: ref.requestId } : { jobId: ref.jobId });
  }

  return {
    id: 'upload_post',

    async validate(): Promise<ValidateResult> {
      try {
        const { body } = await send('GET', '/uploadposts/me', { mutating: false });
        const me = parseOk(meSchema, body, 'account summary', false);
        const plan = me.plan;
        const canTikTok = !['default', 'free'].includes(plan.toLowerCase());
        const u = me.api_usage;
        const usage = {
          used: u?.used ?? null,
          limit: u?.limit ?? null,
          remaining: u?.remaining ?? null,
          unlimited: u?.unlimited === true,
          resetsAt: parseProviderDate(u?.resets_at ?? null),
        };
        const allowance = usage.unlimited
          ? 'Uploads are unlimited.'
          : usage.remaining !== null
            ? `${usage.remaining} of ${usage.limit ?? '?'} platform uploads left this period.`
            : '';
        const tiktok = canTikTok ? '' : ' TikTok posting needs a paid Upload-Post plan (Basic or higher); the Free plan refuses it.';
        return { ok: true, plan, usage, canTikTok, detail: `Upload-Post key works (plan: ${plan}). ${allowance}${tiktok}`.replace(/\s+/g, ' ').trim() };
      } catch (error) {
        const e = errorFromThrown(error, false);
        return {
          ok: false,
          errorCode: e.reason,
          detail: e.reason === 'auth' ? 'Upload-Post rejected the API key.' : `Upload-Post could not be checked: ${e.message}`,
        };
      }
    },

    async listProfiles(): Promise<Profile[]> {
      const { body } = await send('GET', '/uploadposts/users', { mutating: false });
      const data = parseOk(z.looseObject({ profiles: z.array(profileSchema).default([]) }), body, 'profile list', false);
      return data.profiles.map(toProfile);
    },

    async createProfile(username: string): Promise<Profile> {
      if (!/^[A-Za-z0-9_@-]{1,100}$/.test(username)) throw new PublishingError('validation', 'The profile name may contain only letters, digits, _, @ and -.');
      try {
        const { body } = await send('POST', '/uploadposts/users', { json: { username }, mutating: true });
        const data = parseOk(z.looseObject({ profile: profileSchema }), body, 'profile', true);
        return toProfile(data.profile);
      } catch (error) {
        // 409 "Username already in use": it exists already; read it.
        if (error instanceof PublishingError && error.httpStatus === 409) return getProfile(username);
        throw error;
      }
    },

    async connectUrl(profile, opts): Promise<ConnectUrl> {
      // Every call without preserve_settings clears what it does not send: always send the full set.
      const page = config.connectPage ?? {};
      const { body } = await send('POST', '/uploadposts/users/generate-jwt', {
        json: {
          username: profile,
          redirect_url: opts.redirectUrl,
          platforms: opts.platforms,
          show_calendar: false,
          connect_title: page.title ?? 'Connect your channels',
          connect_description: page.description ?? 'Link the accounts the studio may publish to.',
          redirect_button_text: page.buttonText ?? 'Back to the studio',
          ...(page.logoUrl ? { logo_image: page.logoUrl } : {}),
        },
        mutating: true,
      });
      const data = parseOk(z.looseObject({ access_url: z.string().regex(/^https:\/\//) }), body, 'connect link', true);
      return { url: data.access_url, expiresAt: new Date(config.now().getTime() + CONNECT_URL_TTL_MS) };
    },

    async uploadVideo(req): Promise<UploadAccepted> {
      checkUploadRequest(req, config.now());
      const plan = buildUploadPlan(req);
      const form = new FormData();
      for (const [name, value] of plan.fields) form.append(name, value);
      form.append('video', new Blob([new Uint8Array(req.video.bytes)], { type: req.video.mime }), req.video.filename);
      const { status, body } = await send('POST', '/upload', { form, headers: { 'Idempotency-Key': req.requestId }, mutating: true });
      const data = parseOk(uploadSchema, body, 'upload answer', true);
      const requestId = data.request_id ?? req.requestId;
      const base = { requestId, idempotentReplay: data.idempotent_replay === true, notes: plan.notes, raw: body };
      if (status === 202 || data.job_id) {
        return {
          ...base,
          jobId: data.job_id ?? null,
          state: 'scheduled',
          scheduledAt: parseProviderDate(data.scheduled_date ?? null) ?? req.scheduledAt ?? null,
          status: null,
        };
      }
      if (data.results && typeof data.results === 'object' && !Array.isArray(data.results)) {
        const perPlatform = settleStalledRows(normalizeResults(data.results), 'completed');
        return {
          ...base,
          jobId: null,
          state: 'finished',
          scheduledAt: null,
          status: { requestId, externalId: req.externalId, overall: 'completed', providerStatus: 'completed', perPlatform, raw: body },
        };
      }
      return { ...base, jobId: null, state: 'accepted', scheduledAt: null, status: null };
    },

    getStatus,

    async findByExternalId(externalId: string): Promise<UploadStatus | null> {
      if (!externalId || externalId.length > 255) throw new PublishingError('validation', 'The external id must be 1–255 characters.');
      const { body } = await send('GET', '/uploadposts/history', { query: { external_id: externalId, limit: 50 }, mutating: false });
      const data = parseOk(historySchema, body, 'history page', false);
      const inProgress = data.in_progress ?? [];
      if (data.history.length === 0 && inProgress.length === 0) return null;
      const rows: PlatformOutcome[] = data.history.map((row) => normalizePlatformRow(undefined, row));
      for (const item of inProgress) {
        const platform = z.looseObject({ platform: z.string() }).safeParse(item);
        if (platform.success) rows.push({ ...normalizePlatformRow(platform.data.platform, {}), state: 'pending', retry: 'never' });
      }
      const ids = z.looseObject({ request_id: z.string().nullable().optional(), job_id: z.string().nullable().optional() });
      const first = [...data.history, ...inProgress].map((r) => ids.safeParse(r)).find((r) => r.success && r.data.request_id);
      const firstJob = [...data.history, ...inProgress].map((r) => ids.safeParse(r)).find((r) => r.success && r.data.job_id);
      return {
        requestId: (first?.success && first.data.request_id) || '',
        ...(firstJob?.success && firstJob.data.job_id ? { jobId: firstJob.data.job_id } : {}),
        externalId,
        overall: inProgress.length > 0 ? 'in_progress' : 'completed',
        providerStatus: inProgress.length > 0 ? 'in_progress' : 'history',
        perPlatform: mergeOutcomes(rows),
        raw: body,
      };
    },

    async cancelScheduled(jobId: string) {
      try {
        await send('DELETE', `/uploadposts/schedule/${encodeURIComponent(jobId)}`, { mutating: true });
        return { cancelled: true, tooLate: false };
      } catch (error) {
        if (error instanceof PublishingError && error.reason === 'too_late') return { cancelled: false, tooLate: true };
        throw error;
      }
    },

    async retryFailed(requestId: string): Promise<UploadAccepted> {
      const { body } = await send('POST', '/uploadposts/posts/retry', { json: { request_id: requestId }, mutating: true });
      const data = parseOk(retrySchema, body, 'retry answer', true);
      return {
        requestId: data.request_id,
        jobId: data.job_id ?? null,
        state: 'accepted',
        scheduledAt: null,
        idempotentReplay: false,
        status: null,
        notes: ['Only the failed platforms are retried; published ones are never posted again.'],
        raw: body,
      };
    },

    async analytics(requestId: string): Promise<PostMetrics[]> {
      const { body } = await send('GET', `/uploadposts/post-analytics/${encodeURIComponent(requestId)}`, { mutating: false });
      const data = parseOk(analyticsSchema, body, 'analytics', false);
      return Object.entries(data.platforms).map(([platform, value]) => {
        const row = analyticsRowSchema.safeParse(value);
        if (!row.success) return { platform, postId: null, postUrl: null, views: null, likes: null, comments: null, shares: null, error: 'Unreadable analytics row.', raw: value };
        const r = row.data;
        const m = r.post_metrics ?? null;
        const error = sanitizeMessage(r.post_metrics_error) ?? (r.success === false ? (sanitizeMessage(r.message) ?? 'Not available.') : undefined);
        return {
          platform,
          postId: r.platform_post_id === null || r.platform_post_id === undefined ? null : String(r.platform_post_id),
          postUrl: typeof r.post_url === 'string' && /^https?:\/\//.test(r.post_url) ? r.post_url : null,
          views: metricOf(m, 'views'),
          likes: metricOf(m, 'likes'),
          comments: metricOf(m, 'comments'),
          shares: metricOf(m, 'shares'),
          ...(error ? { error } : {}),
          raw: value,
        };
      });
    },

    verifyWebhook(rawBody, headers, secret) {
      return verifyUploadPostWebhook(rawBody, headers, secret, config.now());
    },
  };
}
