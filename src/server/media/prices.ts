/**
 * Price candidates in running text ("$12", "$1,299.00", "€9,99", "1.299,00 EUR", "USD 12").
 * A candidate is evidence to show a person, never a decision: when a file says $12 and the
 * checkout says $15 the evidence domain raises a conflict (REQUIREMENTS E3).
 */
import type { DetectedPrice, Locator } from '@/db/types';
import { minorUnitDigits } from '@/lib/money';

const SYMBOLS: Record<string, string> = {
  US$: 'USD',
  CA$: 'CAD',
  A$: 'AUD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'JPY',
  '₹': 'INR',
};
const CODES = 'USD|EUR|GBP|CAD|AUD|NZD|JPY|INR|MXN|BRL|CHF|SEK|NOK|DKK|PLN';
// 1,299.00 | 1.299,00 | 12 | 9,99
const NUM = '\\d{1,3}(?:[,.\\u202f]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';
const PRICE_PATTERN =
  `(?:(US\\$|CA\\$|A\\$|[$€£¥₹])\\s?(${NUM}))` + // $12  $1,299.00  €9,99
  `|(?:\\b(${CODES})\\s?(${NUM}))` + // USD 12
  `|(?:(?<![\\d.,])(${NUM})\\s?(${CODES})\\b)`; // 12 USD  1.299,00 EUR

export interface TextPrice {
  /** Decimal amount as written (12, 9.99, 1299). */
  amount: number;
  currency: string;
  /** The matched text. */
  raw: string;
  index: number;
}

/** "1,299.00" | "9,99" | "1.299,00" → number, or null when it is not an amount. */
export function parseAmount(raw: string): number | null {
  let s = String(raw).replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) {
    // Comma last: decimal comma ("9,99", "1.299,00") or a thousands comma ("1,299").
    s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma === -1 && /\.\d{3}$/.test(s) && s.indexOf('.') !== lastDot) {
    // Several dots and no comma: dots are thousands separators ("1.299.000").
    s = s.replace(/\./g, '');
  } else {
    s = s.replace(/,/g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Every price-looking amount in `text`. A bare "$" is read as `dollarCurrency` (default USD);
 * pass the workspace currency when it is another dollar.
 */
export function findPricesInText(text: string, opts: { dollarCurrency?: string } = {}): TextPrice[] {
  const out: TextPrice[] = [];
  const pattern = new RegExp(PRICE_PATTERN, 'g');
  for (const m of text.matchAll(pattern)) {
    const symbol = m[1];
    const currency = symbol ? (symbol === '$' ? (opts.dollarCurrency ?? 'USD') : SYMBOLS[symbol]) : (m[3] ?? m[6]);
    const amount = parseAmount(m[2] ?? m[4] ?? m[5] ?? '');
    if (!currency || amount === null || amount <= 0 || amount >= 1_000_000) continue;
    out.push({ amount, currency: currency.toUpperCase(), raw: m[0], index: m.index });
  }
  return out;
}

/** Decimal amount → integer minor units for the currency (12 USD → 1200, 500 JPY → 500). */
export function amountToMinor(amount: number, currency: string): number {
  return Math.round(amount * 10 ** minorUnitDigits(currency));
}

function excerptAround(text: string, index: number, length: number, radius = 48): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + length + radius);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * Price candidates in located segments (the output of pdfSegments, docxSegments or
 * textSegments), each with the locator of the segment it was found in. The same amount found
 * twice in one segment is reported once.
 */
export function detectPrices(
  segments: readonly { locator: Locator; text: string }[],
  opts: { dollarCurrency?: string; confidence?: DetectedPrice['confidence']; max?: number } = {},
): DetectedPrice[] {
  const out: DetectedPrice[] = [];
  const max = opts.max ?? 50;
  for (const segment of segments) {
    const seen = new Set<string>();
    for (const price of findPricesInText(segment.text, opts)) {
      const amountMinor = amountToMinor(price.amount, price.currency);
      const key = `${amountMinor} ${price.currency}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        amountMinor,
        currency: price.currency,
        locator: segment.locator,
        excerpt: excerptAround(segment.text, price.index, price.raw.length),
        confidence: opts.confidence ?? 'medium',
      });
      if (out.length >= max) return out;
    }
  }
  return out;
}
