/**
 * The bundled font faces (files in assets/fonts, licenses in assets/fonts/LICENSES.md).
 *
 * Canvas rule learned the hard way: every face is registered with an explicit alias and an
 * explicit weight. Without a weight the face registered last wins for the whole family, and
 * regular text comes out bold. Drawing code refers to the aliases only, never to a generic
 * family such as `sans-serif`, so no font is ever taken from the host system.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fontsDir } from './paths';
import { cleanForFont, readFontCoverage } from './workers/glyphs';
import type { FontFace } from './workers/protocol';

export const FONT_SANS = 'Studio Sans';
export const FONT_DISPLAY = 'Studio Display';
export const FONT_MONO = 'Studio Mono';
export const FONT_HAND = 'Studio Hand';

export const FONT_FACES: readonly FontFace[] = [
  { alias: FONT_SANS, file: 'DMSans-Regular.ttf', weight: 400 },
  { alias: FONT_SANS, file: 'DMSans-Medium.ttf', weight: 500 },
  { alias: FONT_SANS, file: 'DMSans-Bold.ttf', weight: 700 },
  { alias: FONT_DISPLAY, file: 'SpaceGrotesk-Medium.ttf', weight: 500 },
  { alias: FONT_DISPLAY, file: 'SpaceGrotesk-Bold.ttf', weight: 700 },
  { alias: FONT_MONO, file: 'DMMono-Regular.ttf', weight: 400 },
  { alias: FONT_MONO, file: 'DMMono-Medium.ttf', weight: 500 },
  { alias: FONT_HAND, file: 'Caveat-Bold.ttf', weight: 700 },
];

export function fontPath(file: string): string {
  return path.join(fontsDir(), file);
}

/** Throws a plain Error naming the first missing font file (a deployment problem, not user input). */
export function assertFontsPresent(): void {
  for (const face of FONT_FACES) {
    const full = fontPath(face.file);
    // The comment keeps the Next.js build from tracing the whole project for this runtime path.
    if (!existsSync(/* turbopackIgnore: true */ full)) throw new Error(`Font file is missing: ${full}. The fonts ship in assets/fonts; set ASSETS_DIR if assets live elsewhere.`);
  }
}

const coverageCache = new Map<string, Set<number>>();

/**
 * Code points a font family can draw, read from the first face of that family (the same
 * choice the renderer makes in ./workers/draw.ts). Cached per process.
 */
export function fontCoverage(alias: string): Set<number> {
  const known = coverageCache.get(alias);
  if (known) return known;
  const face = FONT_FACES.find((f) => f.alias === alias);
  if (!face) throw new Error(`Unknown font family: ${alias}`);
  const covered = readFontCoverage(fontPath(face.file));
  coverageCache.set(alias, covered);
  return covered;
}

/** Distinct characters of `text` that the family can neither draw nor replace with a plain equivalent. */
export function charactersMissingFrom(text: string, alias: string): string[] {
  return cleanForFont(text, fontCoverage(alias)).dropped;
}
