/**
 * Presenter video prices and cost math (presenter-video design §12, REQUIREMENTS B3, B6).
 *
 * List prices in USD, copied by hand from the providers' public pages on `asOf`. The bill is
 * the truth: xAI reports each request's cost (`usage.cost_in_usd_ticks`); Higgsfield quotes
 * through its free `/estimate` and charges that fixed rate, nothing for failed, moderated or
 * cancelled requests. Override without a deploy through PRESENTER_VIDEO_PRICE_OVERRIDES (a JSON
 * array of rows). xAI's own pages disagree on whether resolution changes the video price, so
 * xAI reservations add PRESENTER_VIDEO_RESERVE_MARGIN (default 25 %) and settle on the bill.
 *
 * Money stays in integers: micro-USD internally, the workspace currency's minor units at the
 * boundary, always rounded up (a reservation never under-holds).
 */
import { z } from 'zod';
import { BlockedError } from '@/lib/errors';
import { isMinorAmount, minorUnitDigits } from '@/lib/money';
import type { Charged, Meter, PresenterVideoProviderId, Quote } from './types';

export type PriceUnit = Meter['unit'];
export type PriceProvider = PresenterVideoProviderId;

export interface PresenterPriceRow {
  provider: PriceProvider;
  model: string;
  unit: PriceUnit;
  /** USD per unit. */
  usd: number;
  /** Resolution or mode when the price depends on it (`720p`, `sound_off`). */
  variant?: string;
  asOf: string;
}

const AS_OF = '2026-12-16';

export const DEFAULT_PRESENTER_PRICES: readonly PresenterPriceRow[] = [
  // xAI (docs.grok.com pricing and model pages).
  { provider: 'xai', model: 'grok-imagine-video-1.5-2026-05-30', unit: 'second', usd: 0.08, asOf: AS_OF },
  { provider: 'xai', model: 'grok-imagine-video-1.5', unit: 'second', usd: 0.08, asOf: AS_OF },
  { provider: 'xai', model: 'grok-imagine-video-1.5-lite', unit: 'second', usd: 0.02, asOf: AS_OF },
  { provider: 'xai', model: 'grok-imagine-video', unit: 'second', usd: 0.05, asOf: AS_OF },
  { provider: 'xai', model: 'grok-imagine-image-2.0', unit: 'image', usd: 0.04, asOf: AS_OF },
  { provider: 'xai', model: 'grok-imagine-image', unit: 'image', usd: 0.02, asOf: AS_OF },
  { provider: 'xai', model: 'xai-tts', unit: 'char', usd: 0.000015, asOf: AS_OF },
  // Higgsfield API (open.higgsfield.ai console prices; /estimate is authoritative per account).
  { provider: 'higgsfield', model: 'higgsfield/ai-influencer', unit: 'request', usd: 0.05, asOf: AS_OF },
  { provider: 'higgsfield', model: 'higgsfield-ai/soul/v2/standard', unit: 'image', usd: 0.0057, variant: '1080p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'higgsfield-ai/soul/v2/standard', unit: 'image', usd: 0.0032, variant: '720p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'higgsfield-ai/soul/v2/image-to-image', unit: 'image', usd: 0.0057, variant: '1080p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'higgsfield-ai/soul/v2/image-to-image', unit: 'image', usd: 0.0032, variant: '720p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'soul-id', unit: 'request', usd: 2.5, asOf: AS_OF },
  { provider: 'higgsfield', model: 'wan/v2.6/image-to-video', unit: 'second', usd: 0.0752, variant: '720p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'wan/v2.6/image-to-video', unit: 'second', usd: 0.1129, variant: '1080p', asOf: AS_OF },
  { provider: 'higgsfield', model: 'kling-video/v3.0/pro/image-to-video', unit: 'second', usd: 0.0962, variant: 'sound_off', asOf: AS_OF },
  { provider: 'higgsfield', model: 'kling-video/v3.0/pro/image-to-video', unit: 'second', usd: 0.1443, variant: 'sound_on', asOf: AS_OF },
  // Simulator shadow table: xAI's rates where xAI has the step, Higgsfield's otherwise.
  { provider: 'simulator', model: 'sim-video-1', unit: 'second', usd: 0.08, asOf: AS_OF },
  { provider: 'simulator', model: 'sim-image-1', unit: 'image', usd: 0.04, asOf: AS_OF },
  { provider: 'simulator', model: 'sim-sheet-1', unit: 'request', usd: 0.05, asOf: AS_OF },
  { provider: 'simulator', model: 'sim-training-1', unit: 'request', usd: 2.5, asOf: AS_OF },
  { provider: 'simulator', model: 'sim-tts-1', unit: 'char', usd: 0.000015, asOf: AS_OF },
];

const priceRowSchema = z.object({
  provider: z.enum(['xai', 'higgsfield', 'simulator']),
  model: z.string().min(1).max(120),
  unit: z.enum(['second', 'image', 'request', 'char']),
  usd: z.number().finite().nonnegative().max(1_000),
  variant: z.string().min(1).max(40).optional(),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

let warnedBadOverrides = false;

const rowKey = (r: Pick<PresenterPriceRow, 'provider' | 'model' | 'unit' | 'variant'>) => `${r.provider}:${r.model}:${r.unit}:${r.variant ?? ''}`;

/** The built-in table with PRESENTER_VIDEO_PRICE_OVERRIDES applied. Invalid overrides are ignored (warned once). */
export function loadPresenterPriceTable(overridesJson: string | undefined = process.env.PRESENTER_VIDEO_PRICE_OVERRIDES): PresenterPriceRow[] {
  if (!overridesJson?.trim()) return [...DEFAULT_PRESENTER_PRICES];
  let overrides: PresenterPriceRow[];
  try {
    overrides = z
      .array(priceRowSchema)
      .max(200)
      .parse(JSON.parse(overridesJson))
      .map((r) => ({ ...r, asOf: r.asOf ?? 'override' }));
  } catch {
    if (!warnedBadOverrides) {
      warnedBadOverrides = true;
      console.warn('PRESENTER_VIDEO_PRICE_OVERRIDES is not a valid JSON array of price rows; using the built-in presenter prices.');
    }
    return [...DEFAULT_PRESENTER_PRICES];
  }
  const replaced = new Set(overrides.map(rowKey));
  return [...DEFAULT_PRESENTER_PRICES.filter((r) => !replaced.has(rowKey(r))), ...overrides];
}

/** Exact row first; a row without a variant matches any variant. */
export function findPresenterPrice(
  table: readonly PresenterPriceRow[],
  provider: PriceProvider,
  model: string,
  unit: PriceUnit,
  variant?: string,
): PresenterPriceRow | null {
  const candidates = table.filter((r) => r.provider === provider && r.model === model && r.unit === unit);
  return candidates.find((r) => r.variant === variant) ?? candidates.find((r) => r.variant === undefined) ?? null;
}

export const DEFAULT_RESERVE_MARGIN = 0.25;
/** Added to reservations converted from USD into another currency (the owner's rate may lag). */
export const FX_RESERVE_BUFFER = 0.03;

/** PRESENTER_VIDEO_RESERVE_MARGIN as a fraction, 0–2; anything else falls back to 0.25. */
export function loadReserveMargin(raw: string | undefined = process.env.PRESENTER_VIDEO_RESERVE_MARGIN): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_RESERVE_MARGIN;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 2 ? value : DEFAULT_RESERVE_MARGIN;
}

/* ───────────── units ───────────── */

/** 1 USD = 10,000,000,000 ticks, so 1 micro-USD = 10,000 ticks. Rounded up. */
export function ticksToMicroUsd(ticks: number): number {
  if (!Number.isFinite(ticks) || ticks < 0) throw new RangeError('Ticks must be a non-negative number.');
  return Math.ceil(ticks / 10_000);
}

/** "0.094" or 0.094 → 94,000 micro-USD (exact for decimal strings; rounded up past 6 places). Null when not an amount. */
export function usdToMicroUsd(usd: string | number): number | null {
  if (typeof usd === 'number') {
    if (!Number.isFinite(usd) || usd < 0 || usd > 1e6) return null;
    return Math.ceil(usd * 1e6 - 1e-6);
  }
  const text = usd.trim();
  const m = /^(\d{1,7})(?:\.(\d{1,12}))?$/.exec(text);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = (m[2] ?? '').padEnd(12, '0');
  const micros = Number(frac.slice(0, 6));
  const rest = /[1-9]/.test(frac.slice(6)) ? 1 : 0;
  return whole * 1_000_000 + micros + rest;
}

/** 94000 → "0.094". */
export function microUsdToUsdString(micro: number): string {
  const whole = Math.floor(micro / 1_000_000);
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export interface CostConversion {
  /** The workspace currency (ISO 4217). */
  currency: string;
  /** Units of `currency` per 1 USD, set by the owner when the currency is not USD. */
  usdRate?: number | null;
}

/**
 * Micro-USD → minor units of the workspace currency, rounded up. USD needs no rate; any other
 * currency needs the owner's rate (null without it: a missing quote, B6). `reserve` adds the
 * conversion buffer.
 */
export function microUsdToMinor(micro: number, conv: CostConversion, opts: { reserve?: boolean } = {}): number | null {
  if (!Number.isFinite(micro) || micro < 0) return null;
  const currency = conv.currency.toUpperCase();
  if (currency === 'USD') return Math.ceil(micro / 10_000 - 1e-9);
  const rate = conv.usdRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return null;
  const factor = 10 ** minorUnitDigits(currency) * (opts.reserve ? 1 + FX_RESERVE_BUFFER : 1);
  return Math.ceil((micro * rate * factor) / 1_000_000 - 1e-9);
}

/* ───────────── quotes ───────────── */

export interface QuoteInput {
  /** The provider's price for the request, in micro-USD (no margin). */
  microUsd: number;
  /** Fraction added for the reservation (xAI and the simulator; 0 for Higgsfield estimates). */
  margin: number;
  conv: CostConversion;
  source: Quote['source'];
  basis: string;
}

/** A quote in the workspace currency. Throws BlockedError('missing_quote') when it cannot be converted. */
export function buildQuote(input: QuoteInput): Quote {
  if (!Number.isSafeInteger(input.microUsd) || input.microUsd < 0) {
    throw new BlockedError('missing_quote', 'The presenter video price could not be worked out, so nothing was reserved.');
  }
  const reserveMicroUsd = Math.ceil(input.microUsd * (1 + Math.max(0, input.margin)) - 1e-9);
  const estimateMaxMinor = microUsdToMinor(reserveMicroUsd, input.conv, { reserve: true });
  if (estimateMaxMinor === null) {
    throw new BlockedError(
      'missing_quote',
      `Presenter video providers bill in US dollars and this workspace uses ${input.conv.currency.toUpperCase()}. Set the dollar exchange rate for presenter video before paying for clips.`,
      { currency: input.conv.currency },
    );
  }
  if (!isMinorAmount(estimateMaxMinor)) {
    throw new BlockedError('missing_quote', 'The presenter video quote is larger than the app can reserve.');
  }
  return {
    estimateMaxMinor,
    currency: input.conv.currency.toUpperCase(),
    usd: microUsdToUsdString(input.microUsd),
    microUsd: input.microUsd,
    reserveMicroUsd,
    basis: input.basis,
    source: input.source,
  };
}

/** Price × quantity from the table, in micro-USD (rounded up), or null when the table has no row. */
export function meterMicroUsd(table: readonly PresenterPriceRow[], provider: PriceProvider, meter: Meter): { microUsd: number; row: PresenterPriceRow } | null {
  const row = findPresenterPrice(table, provider, meter.model, meter.unit, meter.variant);
  if (!row) return null;
  return { microUsd: Math.ceil(row.usd * 1e6 * meter.quantity - 1e-6), row };
}

const UNIT_WORD: Record<PriceUnit, [string, string]> = {
  second: ['second', 'seconds'],
  image: ['image', 'images'],
  request: ['request', 'requests'],
  char: ['character', 'characters'],
};

function trimDecimals(value: number, digits: number): string {
  return value.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/** "4 seconds at $0.08 per second (grok-imagine-video-1.5-2026-05-30, list price checked 2026-12-16)". */
export function describeMeter(meter: Meter, row: PresenterPriceRow): string {
  const [one, many] = UNIT_WORD[meter.unit];
  const qty = `${meter.quantity} ${meter.quantity === 1 ? one : many}`;
  const rate = row.usd >= 0.001 ? `$${trimDecimals(row.usd, 4)} per ${one}` : `$${trimDecimals(row.usd * 1_000_000, 2)} per million ${many}`;
  return `${qty} at ${rate} (${row.model}${row.variant ? `, ${row.variant}` : ''}, list price checked ${row.asOf})`;
}

/* ───────────── settlement ───────────── */

export type CostBasis = 'billed' | 'quoted' | 'modeled' | 'unbilled_estimate';

export interface SettlementInput {
  provider: PresenterVideoProviderId | 'xai_tts';
  outcome: 'succeeded' | 'failed' | 'moderated' | 'cancelled';
  billedMicroUsd?: number;
  charged?: Charged;
  quote: Pick<Quote, 'microUsd' | 'estimateMaxMinor'>;
  conv: CostConversion;
}

export interface Settlement {
  /** What to pass to `settleCost`. */
  actualMinor: number;
  costBasis: CostBasis;
  billedMicroUsd?: number;
  /** True when the owner should check the provider's console (cost settled without a bill). */
  needsReconciliation: boolean;
  memo: string;
}

/**
 * What a finished generation costs (§12):
 * - a reported bill (xAI usage) is `billed`, whatever the outcome;
 * - xAI without a bill: the quoted maximum as `unbilled_estimate`, flagged for reconciliation;
 * - Higgsfield completed: the estimate as `quoted`; failed, moderated, cancelled: 0 (not charged);
 * - simulator: `modeled` at the quote on success, 0 otherwise.
 */
export function settleGeneration(input: SettlementInput): Settlement {
  const { provider, outcome, conv } = input;
  if (input.billedMicroUsd !== undefined && provider !== 'simulator') {
    const actual = microUsdToMinor(input.billedMicroUsd, conv);
    if (actual !== null) {
      return { actualMinor: actual, costBasis: 'billed', billedMicroUsd: input.billedMicroUsd, needsReconciliation: false, memo: `Billed by the provider: $${microUsdToUsdString(input.billedMicroUsd)}.` };
    }
  }
  if (provider === 'simulator') {
    const amount = outcome === 'succeeded' ? (microUsdToMinor(input.quote.microUsd, conv) ?? input.quote.estimateMaxMinor) : 0;
    return { actualMinor: amount, costBasis: 'modeled', needsReconciliation: false, memo: 'Simulated: modeled at the shadow price; nothing was billed.' };
  }
  if (provider === 'xai_tts') {
    // A fixed published rate per character, answered synchronously: the price is the bill.
    const amount = outcome === 'succeeded' ? (microUsdToMinor(input.quote.microUsd, conv) ?? input.quote.estimateMaxMinor) : 0;
    return { actualMinor: amount, costBasis: 'quoted', needsReconciliation: false, memo: `xAI speech at the published rate per character ($${microUsdToUsdString(input.quote.microUsd)}).` };
  }
  if (provider === 'higgsfield') {
    if (outcome !== 'succeeded') {
      return { actualMinor: 0, costBasis: 'quoted', needsReconciliation: false, memo: `Higgsfield does not charge ${outcome} requests.` };
    }
    const amount = microUsdToMinor(input.quote.microUsd, conv) ?? input.quote.estimateMaxMinor;
    return { actualMinor: amount, costBasis: 'quoted', needsReconciliation: false, memo: `Higgsfield's fixed rate as estimated before the request ($${microUsdToUsdString(input.quote.microUsd)}).` };
  }
  if (input.charged === 'no') {
    return { actualMinor: 0, costBasis: 'quoted', needsReconciliation: false, memo: 'The provider reported no charge.' };
  }
  return {
    actualMinor: input.quote.estimateMaxMinor,
    costBasis: 'unbilled_estimate',
    needsReconciliation: true,
    memo: 'No bill came with the result: the quoted maximum is recorded until the cost is checked in the provider console.',
  };
}
