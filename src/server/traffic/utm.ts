/**
 * UTM fields and other values that end up in public URLs carry opaque IDs only
 * (REQUIREMENTS A3, O8). These checks are pure and unit-tested.
 */
import type { UtmFields } from '@/db/types';
import { ValidationError } from '@/lib/errors';

/** Lowercase letters, digits, dot, underscore and hyphen; nothing that reads like a person. */
const OPAQUE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * True when a value looks like personal data: an email address, a phone number, a long run of
 * digits, or a name-like phrase with spaces. Deliberately strict: a UTM value is a code.
 */
export function looksPersonal(value: string): boolean {
  const v = value.trim();
  if (/@/.test(v) || /%40/i.test(v)) return true;
  if (/\+?\d[\d\s().-]{6,}\d/.test(v)) return true;
  if (/\d{7,}/.test(v)) return true;
  if (/\s/.test(v)) return true;
  return false;
}

export function opaqueCode(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Validate UTM fields. Throws a ValidationError with a message per field. */
export function assertOpaqueUtm(utm: UtmFields): UtmFields {
  const fieldErrors: Record<string, string[]> = {};
  const check = (key: keyof UtmFields, value: string | undefined, required: boolean) => {
    if (value === undefined || value === '') {
      if (required) fieldErrors[`utm.${key}`] = [`utm_${key} is required.`];
      return;
    }
    if (looksPersonal(value)) {
      fieldErrors[`utm.${key}`] = [`utm_${key} looks like personal data. Tracking tags carry opaque codes only, never names, emails or phone numbers.`];
      return;
    }
    if (!OPAQUE.test(value)) {
      fieldErrors[`utm.${key}`] = [`utm_${key} may use lowercase letters, digits, dots, hyphens and underscores only (up to 64).`];
    }
  };
  check('source', utm.source, true);
  check('medium', utm.medium, true);
  check('campaign', utm.campaign, true);
  check('content', utm.content, false);
  const first = Object.values(fieldErrors)[0]?.[0];
  if (first) throw new ValidationError(first, { fieldErrors });
  return { source: utm.source, medium: utm.medium, campaign: utm.campaign, ...(utm.content ? { content: utm.content } : {}) };
}

/** Query parameters of a destination URL that would carry personal data. */
export function personalQueryParams(url: URL): string[] {
  const out: string[] = [];
  for (const [key, value] of url.searchParams) {
    if (/^(email|e-mail|mail|phone|tel|name|first_?name|last_?name|address|customer|user(_?id)?)$/i.test(key) || /@|%40/.test(value)) {
      out.push(key);
    }
  }
  return out;
}

/** Add UTM fields to a destination URL, replacing any existing utm_* values. */
export function withUtm(destination: string, utm: UtmFields): string {
  const url = new URL(destination);
  url.searchParams.set('utm_source', utm.source);
  url.searchParams.set('utm_medium', utm.medium);
  url.searchParams.set('utm_campaign', utm.campaign);
  if (utm.content) url.searchParams.set('utm_content', utm.content);
  else url.searchParams.delete('utm_content');
  return url.toString();
}
