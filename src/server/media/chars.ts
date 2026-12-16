/**
 * Character classes built from code points. Invisible characters (zero-width spaces, direction
 * marks, control codes) are named here by number, so none of them has to appear in a source
 * file where nobody could see it.
 */

type Range = number | readonly [number, number];

const escapeCodePoint = (code: number): string => `\\u{${code.toString(16)}}`;

/** A RegExp matching one character out of the given code points and ranges. */
export function charClass(ranges: readonly Range[], flags = 'gu'): RegExp {
  const body = ranges.map((r) => (typeof r === 'number' ? escapeCodePoint(r) : `${escapeCodePoint(r[0])}-${escapeCodePoint(r[1])}`)).join('');
  return new RegExp(`[${body}]`, flags.includes('u') ? flags : `${flags}u`);
}

/** C0 control codes except tab, line feed and carriage return, plus DEL. */
export const CONTROL_RANGES: readonly Range[] = [[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], 0x7f];

/**
 * Characters with no glyph of their own: zero-width spaces and joiners (200B-200F), line and
 * paragraph separators and direction overrides (2028-202E), invisible operators (2060-206F),
 * variation selectors (FE00-FE0F, E0100-E01EF) and the byte-order mark (FEFF).
 */
export const INVISIBLE_RANGES: readonly Range[] = [
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfe00, 0xfe0f],
  0xfeff,
  [0xe0100, 0xe01ef],
];

/**
 * No-break and zero-width spaces that should read as an ordinary space. Global flag, used only
 * with String.replace (which always scans from the start), so one shared object is safe.
 */
export const ODD_SPACES: RegExp = /* @__PURE__ */ charClass([0xa0, 0x2007, 0x2009, 0x202f, [0x200b, 0x200d], 0xfeff]);
