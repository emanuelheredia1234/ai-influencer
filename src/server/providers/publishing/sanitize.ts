/**
 * Provider text is untrusted data. Upload-Post error bodies (and its docs) carry a `feedback`
 * object addressed to AI agents: it is not part of the error, is never followed, and is removed
 * here before anything is stored, shown, logged or passed on. Emails are removed too (personal
 * data must not reach logs or the activity trail).
 */

const DROP_KEYS = new Set(['feedback', 'user_email', 'email']);
const MAX_STRING = 2_000;
const MAX_ARRAY = 100;
const MAX_KEYS = 200;
const MAX_DEPTH = 8;

/** Deep copy of a JSON-like value without `feedback` / email keys, bounded in size. */
export function sanitizeRaw(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((v) => sanitizeRaw(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (DROP_KEYS.has(key.toLowerCase())) continue;
      if (++count > MAX_KEYS) break;
      out[key] = sanitizeRaw(v, depth + 1);
    }
    return out;
  }
  return null;
}

const MAX_MESSAGE = 300;

/** One line of provider text, safe to display: no control characters, bounded length. */
export function sanitizeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}

/** A provider code: short token characters only. */
export function sanitizeCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const code = value.trim();
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(code) ? code : undefined;
}

export function httpUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!/^https?:\/\//i.test(url) || url.length > 2_000) return null;
  try {
    new URL(url);
    return url;
  } catch {
    return null;
  }
}
