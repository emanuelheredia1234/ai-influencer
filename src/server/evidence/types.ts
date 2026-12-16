/**
 * Row types and small shared helpers of the evidence domain. No database access here.
 */
import type {
  assets,
  claimEvidence,
  claims,
  conflicts,
  offerVersions,
  products,
  rightsGrants,
  sources,
  sourceSegments,
  sourceVersions,
} from '@/db/schema';
import type { Locator } from '@/db/types';
import { formatMoney, minorUnitDigits } from '@/lib/money';

export type Product = typeof products.$inferSelect;
export type Source = typeof sources.$inferSelect;
export type SourceVersion = typeof sourceVersions.$inferSelect;
export type SourceSegment = typeof sourceSegments.$inferSelect;
export type OfferVersion = typeof offerVersions.$inferSelect;
export type Claim = typeof claims.$inferSelect;
export type ClaimEvidenceRow = typeof claimEvidence.$inferSelect;
export type Conflict = typeof conflicts.$inferSelect;
export type RightsGrant = typeof rightsGrants.$inferSelect;
export type AssetRow = typeof assets.$inferSelect;

export type SourceKind = Source['kind'];
export type SourceRole = Source['role'];
export type RightsKind = RightsGrant['subjectType'];

/** Offer fields that carry evidence and can have dependents (`offer_field` dependencies). */
export const OFFER_FIELDS = [
  'title',
  'edition',
  'audience',
  'task',
  'contents',
  'price',
  'renewalTerms',
  'objections',
  'brandVoice',
  'checkoutUrl',
  'allowedPreview',
] as const;
export type OfferField = (typeof OFFER_FIELDS)[number];

/** A URL source counts as overdue when it has not been checked successfully for this long. */
export const REFRESH_INTERVAL_DAYS = 7;

/** Largest product file accepted by the importer. */
export const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;

/**
 * "$12" for whole amounts, "$12.50" otherwise: the short form the owner's queue uses
 * (REQUIREMENTS Q3).
 */
export function priceLabel(minor: number, currency: string): string {
  const full = formatMoney(minor, currency);
  const digits = minorUnitDigits(currency);
  if (digits > 0 && minor % 10 ** digits === 0) {
    const short = full.replace(/[.,]0+(?=\D*$)/, '');
    return short;
  }
  return full;
}

/** Canonical stored form of a price inside a conflict: "1200 USD". */
export function priceValue(minor: number, currency: string): string {
  return `${minor} ${currency.toUpperCase()}`;
}

/** Parse "1200 USD" back. Null when it is not that form. */
export function parsePriceValue(value: string): { minor: number; currency: string } | null {
  const m = /^(\d{1,10}) ([A-Z]{3})$/.exec(value.trim());
  if (!m) return null;
  const minor = Number(m[1]);
  if (!Number.isSafeInteger(minor)) return null;
  return { minor, currency: m[2]! };
}

/** "page 4, line 3", "section Pricing", "https://… (h1 > p)". Plain text for people. */
export function describeLocator(locator: Locator | null | undefined): string {
  if (!locator) return '—';
  const parts: string[] = [];
  if (locator.page !== undefined) parts.push(`page ${locator.page}`);
  if (locator.section) parts.push(`section "${locator.section}"`);
  if (locator.line !== undefined) parts.push(`line ${locator.line}`);
  if (locator.timestampMs !== undefined) parts.push(`at ${(locator.timestampMs / 1000).toFixed(1)} s`);
  if (locator.url) parts.push(locator.url);
  if (locator.selector && !locator.url) parts.push(locator.selector);
  return parts.join(', ') || '—';
}

/** Two locators name the same place when every key either one sets is equal. */
export function sameLocator(a: Locator, b: Locator): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof Locator)[]);
  for (const key of keys) {
    const x = a[key];
    const y = b[key];
    if ((x ?? null) !== (y ?? null)) return false;
  }
  return true;
}

/** Whitespace-collapsed, lowercased text for excerpt matching. */
export function squash(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Spelled-out count for owner copy: "Two drafts", "One draft", "No drafts". */
export function countWords(n: number, singular: string, plural: string): string {
  const words = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
  const word = n >= 0 && n < words.length ? words[n]! : String(n);
  return `${word} ${n === 1 ? singular : plural}`;
}

/** Scanned pages are recorded in the version's extraction note in this fixed form. */
const SCANNED_PREFIX = 'Scanned pages: ';

export function scannedNote(pages: number[], total: number): string | null {
  if (pages.length === 0) return null;
  const list = pages.join(', ');
  const all = pages.length === total;
  return (
    `${SCANNED_PREFIX}${list}. ` +
    (all
      ? 'The file has no readable text layer. It needs text recognition or a manual review; no text was guessed.'
      : `${pages.length === 1 ? 'This page has' : 'These pages have'} no text layer. They need text recognition or a manual review; their text was not guessed.`)
  );
}

/** Page numbers flagged as scans on a source version (from its extraction note). */
export function scannedPagesOf(version: Pick<SourceVersion, 'extractionNote'>): number[] {
  const note = version.extractionNote ?? '';
  if (!note.startsWith(SCANNED_PREFIX)) return [];
  const list = note.slice(SCANNED_PREFIX.length).split('.')[0] ?? '';
  return list
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}
