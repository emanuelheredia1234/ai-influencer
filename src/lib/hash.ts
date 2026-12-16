import { sha256Hex } from './crypto';

/**
 * Canonical JSON: object keys sorted, `undefined` dropped, dates as ISO strings.
 * Two values that are equal as data always produce the same string.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalize(v);
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

/**
 * Content hash used to bind approvals to an exact version (REQUIREMENTS D3).
 * Any material edit changes the hash, so the approval no longer applies.
 */
export function contentHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
