import type { CSSProperties } from 'react';

/**
 * Tones the landing page derives from the brand tokens (src/ui/tokens.ts): mixes of ink,
 * violet, lavender and mint for dark surfaces and quiet marks, no new hues. They are set as
 * custom properties on the page's root and used as `bg-(--lp-ink-card)`, `text-(--lp-on-ink)`
 * and so on. Every text pair keeps 4.5:1 or more (FINAL-SPEC §4).
 */
export const DERIVED = {
  /** Footer and phone bezel. */
  inkDeep: '#141134',
  /** Cards on ink. */
  inkCard: '#241f52',
  /** Hairlines on ink. */
  inkLine: '#3a3474',
  /** Body text on ink (14.44:1). */
  onInk: '#eeebfe',
  /** Secondary text on ink (9.48:1) and on ink cards (8.46:1). */
  onInkMuted: '#c3bbf8',
  /** Borders that must be seen; the rule color of the sample PDF. */
  lineStrong: '#cdd1dc',
  /** Unfilled meter steps and uncommitted budget. */
  lavTint: '#dcd6fc',
  /** De-emphasized bars on ink cards (3.61:1 as a mark). */
  deemph: '#7b74b8',
  /** The video renderer's handwriting pen (src/server/media/video/spec.ts DEFAULT_BRAND.pen). */
  pen: '#1d4ed8',
} as const;

export const LANDING_VARS = {
  '--lp-ink-deep': DERIVED.inkDeep,
  '--lp-ink-card': DERIVED.inkCard,
  '--lp-ink-line': DERIVED.inkLine,
  '--lp-on-ink': DERIVED.onInk,
  '--lp-on-ink-muted': DERIVED.onInkMuted,
  '--lp-line-strong': DERIVED.lineStrong,
  '--lp-lav-tint': DERIVED.lavTint,
  '--lp-deemph': DERIVED.deemph,
  '--lp-pen': DERIVED.pen,
} as CSSProperties;
