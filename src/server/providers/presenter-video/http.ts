/**
 * Shared HTTP plumbing for the presenter video adapters: plain `fetch`, one deadline per call
 * combined with the caller's AbortSignal, JSON bodies read defensively, Retry-After, and the
 * difference between "nothing was sent" and "sent, outcome unknown". No automatic retry here:
 * every retry decision belongs to the caller, which knows whether resending is safe.
 */
import { sanitizeCode, sanitizeMessage } from '../publishing/sanitize';
import { PresenterVideoError } from './types';

/** Errors that prove the request never left this machine. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_INVALID_URL', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UND_ERR_INVALID_ARG']);

function causeCode(error: unknown): string | undefined {
  let e: unknown = error;
  for (let depth = 0; depth < 4 && e && typeof e === 'object'; depth++) {
    const rec = e as { code?: unknown; cause?: unknown };
    if (typeof rec.code === 'string') return rec.code;
    e = rec.cause;
  }
  return undefined;
}

export function isAbortLike(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

/** True when the failure proves nothing reached the provider (refused, unresolvable host). */
export function provedNotSent(error: unknown): boolean {
  if (isAbortLike(error)) return false;
  const code = causeCode(error);
  return code !== undefined && NOT_SENT_CODES.has(code);
}

/** The caller's signal and a deadline, whichever fires first. */
export function deadline(ms: number, outer?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}

export interface HttpAnswer {
  status: number;
  headers: Headers;
  /** Parsed JSON, the raw text when it is not JSON, or null when empty. */
  body: unknown;
}

/** Read a JSON (or text) body with a size cap. */
export async function readAnswer(res: Response, maxBytes = 1_000_000): Promise<HttpAnswer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new PresenterVideoError('bad_response', 'The provider answered with an unexpectedly large body.', { httpStatus: res.status, retryable: true });
  }
  const buffer = new Uint8Array(await res.arrayBuffer());
  if (buffer.length > maxBytes) throw new PresenterVideoError('bad_response', 'The provider answered with an unexpectedly large body.', { httpStatus: res.status, retryable: true });
  const textBody = new TextDecoder().decode(buffer);
  let body: unknown = null;
  if (textBody.trim()) {
    try {
      body = JSON.parse(textBody);
    } catch {
      body = textBody;
    }
  }
  return { status: res.status, headers: res.headers, body };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * One displayable line from a provider error body (FastAPI `detail`, OpenAI-style `error`,
 * plain `message`). Untrusted: shortened, control characters removed, never acted on.
 */
export function providerMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return sanitizeMessage(body);
  const rec = record(body);
  const detail = rec.detail;
  if (typeof detail === 'string') return sanitizeMessage(detail);
  if (Array.isArray(detail)) {
    const first = record(detail[0]);
    return sanitizeMessage(first.msg) ?? sanitizeMessage(first.message);
  }
  const detailRec = record(detail);
  const error = rec.error;
  return (
    sanitizeMessage(detailRec.message) ??
    (typeof error === 'string' ? sanitizeMessage(error) : sanitizeMessage(record(error).message)) ??
    sanitizeMessage(rec.message)
  );
}

/** A short machine code from a provider error body, if it has one. */
export function providerCode(body: unknown): string | undefined {
  const rec = record(body);
  return sanitizeCode(record(rec.detail).code) ?? sanitizeCode(rec.code) ?? sanitizeCode(record(rec.error).code) ?? sanitizeCode(record(rec.error).type);
}

/** Retry-After in milliseconds: seconds or an HTTP date in the header, else `retry_after_seconds` in the body. 1 s–1 h. */
export function retryAfterMs(headers: Headers, body: unknown, now: Date): number | undefined {
  const clamp = (ms: number) => Math.min(3_600_000, Math.max(1_000, Math.round(ms)));
  const header = headers.get('retry-after')?.trim();
  if (header) {
    if (/^\d+(\.\d+)?$/.test(header)) return clamp(Number(header) * 1000);
    const at = Date.parse(header);
    if (!Number.isNaN(at)) return clamp(at - now.getTime());
  }
  const rec = record(body);
  const fromBody = record(rec.detail).retry_after_seconds ?? rec.retry_after_seconds ?? rec.retry_after;
  return typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody >= 0 ? clamp(fromBody * 1000) : undefined;
}

/** `https://…` with no credentials in it, or null. */
export function httpsUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4_000) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * `https://…` on the default port, without credentials, on a public host name: not an IP address,
 * not `localhost`, not a single-label or internal name. For addresses a provider names that the
 * app then sends private files to (presigned uploads). Null otherwise.
 */
export function publicHttpsUrlOrNull(value: unknown): string | null {
  const https = httpsUrlOrNull(value);
  if (!https) return null;
  const url = new URL(https);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.port && url.port !== '443') return null;
  if (host.startsWith('[') || /^[\d.]+$/.test(host) || /^0x/i.test(host)) return null;
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|intranet|lan|home|corp)$/.test(host)) return null;
  return https;
}

/** A provider request id we are willing to put in a URL path. */
export function safeRequestId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : null;
}

/** Map a thrown fetch failure on a read (GET or a free call): retryable unless the caller cancelled. */
export function readFailure(error: unknown, what: string, signal?: AbortSignal): PresenterVideoError {
  if (error instanceof PresenterVideoError) return error;
  if (signal?.aborted) return new PresenterVideoError('unavailable', `${what} was cancelled.`, { retryable: false });
  if (isAbortLike(error)) return new PresenterVideoError('unavailable', `${what} did not answer in time.`, { retryable: true });
  return new PresenterVideoError('unavailable', `${what} could not be reached.`, { retryable: true, detail: { cause: causeCode(error) ?? null } });
}
