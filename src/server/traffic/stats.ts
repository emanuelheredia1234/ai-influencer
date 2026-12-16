/**
 * Pure statistics for page tests (REQUIREMENTS X2, X4). No database, no clock.
 *
 * Paid conversion per exposed session is compared with a 95% interval on the difference
 * (Newcombe's hybrid score interval, built from two Wilson intervals). It behaves well at the
 * small counts a pilot produces, where the plain normal interval does not.
 */

export const Z_95 = 1.959963984540054;
export const Z_80_POWER = 0.8416212335729143;

/** Standard normal cumulative distribution (Abramowitz–Stegun 7.1.26 via erf). */
export function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

/** Wilson score interval for a proportion. With no trials the interval is [0, 1]. */
export function wilsonInterval(successes: number, trials: number, z = Z_95): [number, number] {
  if (!Number.isFinite(trials) || trials <= 0) return [0, 1];
  const n = trials;
  const p = Math.min(Math.max(successes / n, 0), 1);
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export interface ArmCounts {
  exposures: number;
  orders: number;
}

export interface Comparison {
  controlRate: number;
  variantRate: number;
  /** variant − control */
  absoluteDiff: number;
  /** 95% interval on the difference. */
  ci95: [number, number];
  /** Two-sided p-value of the pooled two-proportion z test (1 when undefined). */
  pValue: number;
}

function rate(arm: ArmCounts): number {
  return arm.exposures > 0 ? arm.orders / arm.exposures : 0;
}

/** Newcombe (1998) method 10: difference of two proportions from their Wilson limits. */
export function compareArms(control: ArmCounts, variant: ArmCounts, z = Z_95): Comparison {
  const p1 = rate(control);
  const p2 = rate(variant);
  const [l1, u1] = wilsonInterval(control.orders, control.exposures, z);
  const [l2, u2] = wilsonInterval(variant.orders, variant.exposures, z);
  const d = p2 - p1;
  const lower = d - Math.sqrt((p2 - l2) ** 2 + (u1 - p1) ** 2);
  const upper = d + Math.sqrt((u2 - p2) ** 2 + (p1 - l1) ** 2);

  let pValue = 1;
  const n1 = control.exposures;
  const n2 = variant.exposures;
  if (n1 > 0 && n2 > 0) {
    const pooled = (control.orders + variant.orders) / (n1 + n2);
    const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
    if (se > 0) pValue = Math.min(1, Math.max(0, 2 * (1 - normalCdf(Math.abs(d) / se))));
  }
  return { controlRate: p1, variantRate: p2, absoluteDiff: d, ci95: [Math.max(-1, lower), Math.min(1, upper)], pValue };
}

/**
 * Visitors needed per arm to detect an absolute lift of `minDetectableEffect` over
 * `baselineRate` with a two-sided 5% test and 80% power.
 */
export function sampleSizePerArm(baselineRate: number, minDetectableEffect: number, zAlpha = Z_95, zBeta = Z_80_POWER): number {
  if (!(baselineRate > 0 && baselineRate < 1)) throw new RangeError('The baseline rate must be between 0 and 1.');
  if (!(minDetectableEffect > 0)) throw new RangeError('The smallest improvement must be above 0.');
  const p1 = baselineRate;
  const p2 = Math.min(baselineRate + minDetectableEffect, 0.999999);
  const pBar = (p1 + p2) / 2;
  const a = zAlpha * Math.sqrt(2 * pBar * (1 - pBar));
  const b = zBeta * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  return Math.ceil(((a + b) / (p2 - p1)) ** 2);
}

export type Verdict = 'variant_better' | 'variant_worse' | 'inconclusive';

/**
 * What the interval says. The variant counts as better only when the whole interval is above
 * zero; worse only when it is entirely below. Anything else is inconclusive, and the original
 * page stays (REQUIREMENTS X2).
 */
export function verdictOf(comparison: Comparison): Verdict {
  if (comparison.ci95[0] > 0) return 'variant_better';
  if (comparison.ci95[1] < 0) return 'variant_worse';
  return 'inconclusive';
}

/**
 * Stable 50/50 (or `splitPercent`) assignment of one visitor to one arm: a hash of the
 * experiment and the visitor key, never a random draw per request (REQUIREMENTS X2).
 */
export function assignArm(experimentId: string, visitorKey: string, splitPercent = 50, hash: (s: string) => string): 'control' | 'variant' {
  const hex = hash(`${experimentId}:${visitorKey}`).slice(0, 8);
  const bucket = Number.parseInt(hex, 16) % 100;
  return bucket < splitPercent ? 'variant' : 'control';
}
