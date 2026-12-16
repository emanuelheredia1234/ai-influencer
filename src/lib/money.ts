/**
 * Money is always an integer number of minor units plus an ISO 4217 currency code.
 * No floats cross a function boundary.
 */

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);

/**
 * Largest single amount the app accepts, in minor units. Money columns are 32-bit integers;
 * this bound keeps every amount, and every sum the budget checks, inside that range.
 */
export const MAX_MINOR_AMOUNT = 1_000_000_000;

/** A whole, non-negative amount in minor units that the money columns can hold. */
export function isMinorAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_MINOR_AMOUNT;
}

export function minorUnitDigits(currency: string): number {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2;
}

/** `formatMoney(13230, 'USD')` → `$132.30`; negative values use a real minus sign. */
export function formatMoney(minor: number, currency = 'USD', opts: { sign?: 'auto' | 'always' } = {}): string {
  const digits = minorUnitDigits(currency);
  const abs = Math.abs(minor) / 10 ** digits;
  let body: string;
  try {
    body = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency.toUpperCase(),
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(abs);
  } catch {
    body = `${abs.toFixed(digits)} ${currency.toUpperCase()}`;
  }
  if (minor < 0) return `−${body}`;
  if (opts.sign === 'always' && minor > 0) return `+${body}`;
  return body;
}

/**
 * Parse a human amount ("12", "$12.00", "1,299.50", "12,50") into minor units.
 * Returns null when the text is not an unambiguous amount.
 */
export function parseMoney(input: string, currency = 'USD'): number | null {
  const digits = minorUnitDigits(currency);
  let s = input.trim().replace(/[^\d.,-]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const negative = s.startsWith('-');
  s = s.replace(/-/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  const decimalAt = Math.max(lastDot, lastComma);
  let whole = s;
  let frac = '';
  if (decimalAt !== -1) {
    const tail = s.slice(decimalAt + 1);
    const isDecimal = tail.length > 0 && tail.length <= 2 && digits > 0;
    if (isDecimal) {
      whole = s.slice(0, decimalAt);
      frac = tail;
    }
  }
  whole = whole.replace(/[.,]/g, '');
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac)) return null;
  const minor = Number(whole || '0') * 10 ** digits + Number(frac.padEnd(digits, '0') || '0');
  if (!Number.isSafeInteger(minor)) return null;
  return negative ? -minor : minor;
}

export function sumMinor(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

/** Percentage with a fixed number of decimals, or null when the denominator is zero. */
export function ratio(numerator: number, denominator: number): number | null {
  if (!denominator) return null;
  return numerator / denominator;
}

/** `formatPercent(0.0625)` → `6.25%`; trims trailing zeros (`0.04` → `4%`). */
export function formatPercent(value: number | null, maxDecimals = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const pct = value * 100;
  const fixed = pct.toFixed(maxDecimals);
  return `${fixed.replace(/\.?0+$/, '')}%`;
}

/** Split `total` across weights so the parts sum exactly to `total` (largest remainder). */
export function allocate(total: number, weights: number[]): number[] {
  const weightSum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (weightSum <= 0) {
    const even = Math.trunc(total / weights.length);
    const parts = weights.map(() => even);
    let rest = total - even * weights.length;
    for (let i = 0; rest !== 0; i = (i + 1) % parts.length) {
      parts[i]! += Math.sign(rest);
      rest -= Math.sign(rest);
    }
    return parts;
  }
  const raw = weights.map((w) => (total * w) / weightSum);
  const parts = raw.map((r) => Math.trunc(r));
  let rest = total - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: Math.abs(r - Math.trunc(r)) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; rest !== 0 && k < order.length * 2; k++) {
    const idx = order[k % order.length]!.i;
    parts[idx]! += Math.sign(rest);
    rest -= Math.sign(rest);
  }
  return parts;
}
