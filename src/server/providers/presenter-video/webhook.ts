/**
 * Higgsfield completion webhooks (Standard Webhooks; presenter-video design §6.5).
 *
 * Signed deliveries carry `webhook-id`, `webhook-timestamp` and `webhook-signature` (one or more
 * space-separated `v1,<base64>` entries). The signature is HMAC-SHA256, keyed with the base64
 * part of the account's `whsec_` secret, over `{id}.{timestamp}.{raw body}`. Any entry may
 * match (two during a secret rotation). Timestamps more than five minutes away are refused.
 *
 * Higgsfield signs only after the owner first reveals the secret in its console. Without a
 * secret configured here, a delivery is accepted as an unsigned hint. Either way the body is
 * trusted for one thing only: which request to poll. Output URLs in it are never used; the job
 * reads the result through the authenticated status endpoint, and polling stays the fallback.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { WebhookHint } from './types';

export const HIGGSFIELD_WEBHOOK_TOLERANCE_S = 300;

export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

function header(headers: HeaderSource, name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() === lower && value !== undefined) return Array.isArray(value) ? value.join(' ') : value;
  }
  return null;
}

export type HiggsfieldWebhookVerdict =
  | ({ ok: true } & WebhookHint)
  | {
      ok: false;
      reason: 'missing_signature' | 'bad_signature' | 'stale_timestamp' | 'bad_body' | 'bad_secret';
      /** What the route should answer: 401 and 400 are not retried by Higgsfield; 503 is. */
      httpStatus: 400 | 401 | 503;
    };

const envelopeSchema = z.looseObject({
  request_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  status: z.string().regex(/^[a-z_]{1,40}$/),
});

function secretKey(secret: string): Buffer | null {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('whsec_')) return null;
  const b64 = trimmed.slice('whsec_'.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const key = Buffer.from(b64, 'base64');
  return key.length >= 16 ? key : null;
}

/** The `webhook-signature` value for a payload (tests and fixtures). */
export function signHiggsfieldWebhook(rawBody: string, secret: string, id: string, timestampSeconds: number): string {
  const key = secretKey(secret);
  if (!key) throw new Error('Expected a whsec_ secret.');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestampSeconds}.${rawBody}`, 'utf8').digest('base64')}`;
}

/**
 * Verify one delivery against the raw body. `secret` is the workspace's `whsec_` value, or null
 * when the owner has not added it (unsigned hints are accepted then, and only then).
 */
export function verifyHiggsfieldWebhook(rawBody: string, headers: HeaderSource, secret: string | null, now: Date, toleranceSeconds = HIGGSFIELD_WEBHOOK_TOLERANCE_S): HiggsfieldWebhookVerdict {
  const configured = typeof secret === 'string' && secret.trim() !== '';
  let signed = false;
  let eventId: string | null = null;
  if (configured) {
    const key = secretKey(secret);
    if (!key) return { ok: false, reason: 'bad_secret', httpStatus: 503 };
    const id = header(headers, 'webhook-id')?.trim();
    const timestamp = header(headers, 'webhook-timestamp')?.trim();
    const signatures = header(headers, 'webhook-signature')?.trim();
    if (!id || !timestamp || !signatures) return { ok: false, reason: 'missing_signature', httpStatus: 401 };
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) return { ok: false, reason: 'bad_signature', httpStatus: 401 };
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now.getTime() / 1000 - Number(timestamp)) > toleranceSeconds) {
      return { ok: false, reason: 'stale_timestamp', httpStatus: 401 };
    }
    const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest();
    const match = signatures.split(/\s+/).some((entry) => {
      const [version, value] = entry.split(',', 2);
      if (version !== 'v1' || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
      const given = Buffer.from(value, 'base64');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!match) return { ok: false, reason: 'bad_signature', httpStatus: 401 };
    signed = true;
    eventId = id;
  }
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: 'bad_body', httpStatus: 400 };
  }
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: 'bad_body', httpStatus: 400 };
  const { request_id: providerRequestId, status } = parsed.data;
  // Unsigned deliveries are deduplicated by request and terminal status (Higgsfield's advice).
  return { ok: true, providerRequestId, status, signed, eventId: eventId ?? `${providerRequestId}:${status}` };
}
