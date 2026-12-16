/**
 * Upload-Post webhook verification: `X-Upload-Post-Signature: sha256=<hex>` where
 * hex = HMAC_SHA256(webhook_secret, "<X-Upload-Post-Timestamp>.<raw body>"). Verified on the raw
 * body, constant-time, timestamps older (or newer) than five minutes rejected. Delivery is
 * at-least-once and unordered: dedupe on `deliveryId`, order by `createdAt`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { normalizePlatformRow } from './normalize';
import { sanitizeCode, sanitizeRaw } from './sanitize';
import { PublishingError, type HeaderSource, type WebhookEvent } from './types';

export const UPLOAD_POST_WEBHOOK_TOLERANCE_SECONDS = 300;

export function readHeader(headers: HeaderSource, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== lower || value === undefined) continue;
    return Array.isArray(value) ? value.join(',') : value;
  }
  return null;
}

/** Produce the signature header value for a payload (tests and the simulator). */
export function signUploadPostPayload(rawBody: string, secret: string, timestampSeconds: number): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestampSeconds}.`).update(rawBody, 'utf8').digest('hex')}`;
}

const nullableString = z.string().nullable().optional();
const payloadSchema = z.looseObject({
  event: z.string().optional(),
  request_id: nullableString,
  job_id: nullableString,
  external_id: nullableString,
  profile_username: nullableString,
  platform: nullableString,
  created_at: nullableString,
  result: z.unknown().optional(),
  account_name: nullableString,
  account_id: nullableString,
  status: nullableString,
  reason: nullableString,
  platform_post_id: z.union([z.string(), z.number()]).nullable().optional(),
  checkpoint: nullableString,
  metrics: z.record(z.string(), z.unknown()).nullable().optional(),
});

/** Upload-Post timestamps have no zone suffix; they are read as UTC. */
export function parseProviderDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const text = /[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`;
  const date = new Date(text);
  if (!Number.isNaN(date.getTime())) return date;
  const fallback = new Date(value);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function metric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export function verifyUploadPostWebhook(
  rawBody: string,
  headers: HeaderSource,
  secret: string,
  now: Date,
  toleranceSeconds = UPLOAD_POST_WEBHOOK_TOLERANCE_SECONDS,
): WebhookEvent {
  if (!secret) throw new PublishingError('auth', 'No Upload-Post webhook secret is configured.', { providerCode: 'missing_secret' });
  const timestamp = readHeader(headers, 'x-upload-post-timestamp');
  const signature = readHeader(headers, 'x-upload-post-signature');
  if (!timestamp || !signature) {
    throw new PublishingError('auth', 'The Upload-Post signature headers are missing.', { providerCode: 'missing_headers' });
  }
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now.getTime() / 1000 - Number(timestamp)) > toleranceSeconds) {
    throw new PublishingError('auth', 'The Upload-Post webhook timestamp is too old or too far ahead.', { providerCode: 'stale_timestamp' });
  }
  // Exactly `sha256=` (optional) and 64 hex digits: Buffer.from(…, 'hex') silently stops at the
  // first non-hex character, so the format is checked before decoding.
  const match = /^(?:sha256=)?([0-9a-f]{64})$/i.exec(signature.trim());
  if (!match) throw new PublishingError('auth', 'The Upload-Post webhook signature header is malformed.', { providerCode: 'bad_signature' });
  const given = Buffer.from(match[1]!, 'hex');
  const expected = Buffer.from(signUploadPostPayload(rawBody, secret, Number(timestamp)).slice('sha256='.length), 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new PublishingError('auth', 'The Upload-Post webhook signature does not match.', { providerCode: 'bad_signature' });
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new PublishingError('validation', 'The Upload-Post webhook body is not JSON.');
  }
  const parsed = payloadSchema.safeParse(json);
  if (!parsed.success) throw new PublishingError('validation', 'The Upload-Post webhook body has an unexpected shape.');
  const p = parsed.data;
  const event = (p.event ?? readHeader(headers, 'x-upload-post-event') ?? 'unknown').replace(/\./g, '_').toLowerCase();
  const attemptHeader = readHeader(headers, 'x-upload-post-attempt');
  const platform = p.platform ?? null;

  const isAccount = event.startsWith('social_account_');
  const isMetrics = event === 'post_analytics_updated';
  const postId = p.platform_post_id === null || p.platform_post_id === undefined ? null : String(p.platform_post_id);
  return {
    deliveryId: sanitizeCode(readHeader(headers, 'x-upload-post-delivery')) ?? null,
    attempt: attemptHeader && /^\d+$/.test(attemptHeader) ? Number(attemptHeader) : null,
    event,
    createdAt: parseProviderDate(p.created_at),
    profile: p.profile_username ?? null,
    platform,
    requestId: p.request_id ?? null,
    jobId: p.job_id ?? null,
    externalId: p.external_id ?? null,
    outcome: event === 'upload_completed' && p.result !== undefined ? normalizePlatformRow(platform ?? undefined, p.result) : null,
    account: isAccount && platform ? { platform, accountId: p.account_name ?? p.account_id ?? null, status: p.status ?? null, reason: p.reason ?? null } : null,
    metrics: isMetrics
      ? {
          postId,
          views: metric(p.metrics?.views),
          likes: metric(p.metrics?.likes),
          comments: metric(p.metrics?.comments),
          shares: metric(p.metrics?.shares),
          checkpoint: p.checkpoint ?? null,
        }
      : null,
    raw: sanitizeRaw(json),
  };
}
