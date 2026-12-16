/**
 * Model prices, ESTIMATES ONLY. List prices in USD per 1,000,000 tokens, copied by hand from
 * the providers' public price pages on `asOf`. The invoice is the truth. Override without a
 * deploy through LLM_PRICE_OVERRIDES (a JSON array of PriceRow).
 *
 * USD per million tokens equals micro-USD per token, so tokens × rate is already micro-USD.
 */
import { z } from 'zod';
import type { LlmProviderId } from './errors';

export interface PriceRow {
  provider: LlmProviderId;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  /** Cache-read price; defaults to inputPerMTok. */
  cachedInputPerMTok?: number;
  /** Whole-request tier that applies when the prompt exceeds `thresholdTokens`. */
  longPrompt?: { thresholdTokens: number; inputPerMTok: number; outputPerMTok: number };
  /** ISO date the row was checked. */
  asOf: string;
  /** ISO date from which the row applies (announced price changes). */
  effectiveFrom?: string;
}

export const DEFAULT_PRICES: readonly PriceRow[] = [
  { provider: 'anthropic', model: 'claude-opus-5-5', inputPerMTok: 4, outputPerMTok: 20, cachedInputPerMTok: 0.2, asOf: '2026-11-03' },
  { provider: 'anthropic', model: 'claude-opus-5', inputPerMTok: 5, outputPerMTok: 25, asOf: '2026-11-03' },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.1, asOf: '2026-11-03' },
  { provider: 'anthropic', model: 'claude-sonnet-5', inputPerMTok: 2, outputPerMTok: 10, asOf: '2026-11-03' },
  {
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    longPrompt: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
    asOf: '2026-11-03',
  },
  { provider: 'gemini', model: 'gemini-3.5-flash-lite', inputPerMTok: 0.3, outputPerMTok: 2.5, cachedInputPerMTok: 0.03, asOf: '2026-12-16' },
  { provider: 'gemini', model: 'gemini-3.1-flash-lite', inputPerMTok: 0.25, outputPerMTok: 1.5, cachedInputPerMTok: 0.025, asOf: '2026-12-16' },
  { provider: 'gemini', model: 'gemini-4-hydrogen', inputPerMTok: 1.5, outputPerMTok: 7.5, cachedInputPerMTok: 0.075, asOf: '2026-12-16' },
  { provider: 'gemini', model: 'gemini-3.8-flash', inputPerMTok: 0.75, outputPerMTok: 3.75, cachedInputPerMTok: 0.075, asOf: '2026-12-16' },
  {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    inputPerMTok: 1.5,
    outputPerMTok: 7.5,
    cachedInputPerMTok: 0.15,
    asOf: '2026-12-16',
    effectiveFrom: '2027-01-01',
  },
];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rate = z.number().finite().nonnegative().max(10_000);

const PriceRowSchema = z.object({
  provider: z.enum(['anthropic', 'gemini', 'simulator']),
  model: z.string().min(1).max(100),
  inputPerMTok: rate,
  outputPerMTok: rate,
  cachedInputPerMTok: rate.optional(),
  longPrompt: z
    .object({ thresholdTokens: z.number().int().positive(), inputPerMTok: rate, outputPerMTok: rate })
    .optional(),
  asOf: isoDate,
  effectiveFrom: isoDate.optional(),
});

let warnedBadOverrides = false;

/** The default table with LLM_PRICE_OVERRIDES applied. Invalid overrides are ignored (warned once). */
export function loadPriceTable(overridesJson: string | undefined = process.env.LLM_PRICE_OVERRIDES): PriceRow[] {
  if (!overridesJson?.trim()) return [...DEFAULT_PRICES];
  let overrides: PriceRow[];
  try {
    overrides = z.array(PriceRowSchema).max(200).parse(JSON.parse(overridesJson));
  } catch {
    if (!warnedBadOverrides) {
      warnedBadOverrides = true;
      console.warn('LLM_PRICE_OVERRIDES is not a valid JSON array of price rows; using the built-in prices.');
    }
    return [...DEFAULT_PRICES];
  }
  const key = (r: PriceRow) => `${r.provider}:${r.model}:${r.effectiveFrom ?? ''}`;
  const replaced = new Set(overrides.map(key));
  return [...DEFAULT_PRICES.filter((r) => !replaced.has(key(r))), ...overrides];
}

/** The row in force on `at` (the latest `effectiveFrom` not after that day). */
export function findPrice(table: readonly PriceRow[], provider: LlmProviderId, model: string, at: Date): PriceRow | null {
  const day = at.toISOString().slice(0, 10);
  const rows = table
    .filter((r) => r.provider === provider && r.model === model && (r.effectiveFrom ?? '0000-00-00') <= day)
    .sort((a, b) => (a.effectiveFrom ?? '0000-00-00').localeCompare(b.effectiveFrom ?? '0000-00-00'));
  return rows.at(-1) ?? null;
}

/** Used only if a provider has no row at all (an override table cannot remove the defaults, so in practice never). */
const LAST_RESORT: Omit<PriceRow, 'provider' | 'model'> = { inputPerMTok: 15, outputPerMTok: 75, asOf: '2026-12-16' };

export interface PriceLookup {
  row: PriceRow;
  /** `table`: the model has its own row. `fallback`: it has none and the provider's most expensive row is used. */
  source: 'table' | 'fallback';
}

/**
 * The price for a model, never "free": a model missing from the table (a new id in LLM_MODEL, a
 * provider re-route) is priced at the provider's most expensive row in force, so the AI budget
 * over- rather than under-counts it. Add a row through LLM_PRICE_OVERRIDES to price it exactly.
 */
export function priceFor(table: readonly PriceRow[], provider: LlmProviderId, models: readonly string[], at: Date): PriceLookup {
  for (const model of models) {
    const row = findPrice(table, provider, model, at);
    if (row) return { row, source: 'table' };
  }
  const inForce = [...new Set(table.filter((r) => r.provider === provider).map((r) => r.model))]
    .map((model) => findPrice(table, provider, model, at))
    .filter((r): r is PriceRow => r !== null)
    .sort((a, b) => b.outputPerMTok - a.outputPerMTok || b.inputPerMTok - a.inputPerMTok);
  const top = inForce[0];
  const fallback: PriceRow = top
    ? { ...top, model: models[0] ?? top.model, cachedInputPerMTok: undefined, longPrompt: undefined }
    : { ...LAST_RESORT, provider, model: models[0] ?? 'unknown' };
  return { row: fallback, source: 'fallback' };
}

export interface TokenUsage {
  /** All prompt tokens, cached ones included. */
  inputTokens: number;
  cachedInputTokens: number;
  /** Billed output tokens, thinking included. */
  outputTokens: number;
}

/** Estimated cost in integer micro-USD, rounded up. Unknown model → `priced: false`, 0. */
export function estimateCostMicros(row: PriceRow | null, usage: TokenUsage): { micros: number; priced: boolean; asOf: string | null } {
  if (!row) return { micros: 0, priced: false, asOf: null };
  const long = row.longPrompt && usage.inputTokens > row.longPrompt.thresholdTokens ? row.longPrompt : null;
  const inRate = long?.inputPerMTok ?? row.inputPerMTok;
  const outRate = long?.outputPerMTok ?? row.outputPerMTok;
  const cached = Math.min(Math.max(usage.cachedInputTokens, 0), usage.inputTokens);
  const cachedRate = long ? inRate : (row.cachedInputPerMTok ?? inRate);
  const micro = (usage.inputTokens - cached) * inRate + cached * cachedRate + usage.outputTokens * outRate;
  return { micros: Math.max(0, Math.ceil(micro - 1e-9)), priced: true, asOf: row.asOf };
}
