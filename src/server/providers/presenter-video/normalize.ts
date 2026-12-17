/**
 * What the presenter guard and the prompts read (presenter-video design §11). Owner text is
 * normalised before it is checked and before it goes into a prompt or a spoken line, so the
 * words the guard saw are the words a provider receives:
 *
 * - Unicode NFKC (full-width and "mathematical" letters, ligatures and compatibility spaces
 *   become plain letters and spaces);
 * - format and invisible characters removed (zero-width space and joiners, soft hyphen, bidi
 *   controls, word joiner, BOM, variation selectors, tag characters, Hangul fillers), and the
 *   combining marks that only draw over a letter (strike-through, overlays, enclosing circles);
 * - every dash written as "-", every apostrophe as "'";
 * - inside a word that mixes Latin letters with Cyrillic or Greek lookalikes ("Tаylor" with a
 *   Cyrillic "а"), the lookalikes become the Latin letters they imitate. Words written wholly in
 *   another script are left as they are.
 *
 * Pure functions, no I/O.
 */

/** Format (Cf) and other invisible characters a name can be split with. */
const INVISIBLE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u3164\uFE00-\uFE0F\uFFA0\u{E0100}-\u{E01EF}]/gu;
/** Combining marks that draw over or around a letter without changing it. */
const OVERLAY_MARKS = /[\u0334-\u0338\u20D0-\u20FF]/gu;
const DASHES = /[\u2010-\u2015\u2212\u2E3A\u2E3B\uFE58\uFE63\uFF0D]/g;
const APOSTROPHES = /[\u2018\u2019\u201B\u2032\u02BC\uFF07]/g;

/** NFKC, invisible and overlay characters removed, plain dashes and apostrophes. */
export function normalizePresenterText(value: string): string {
  return value.normalize('NFKC').replace(INVISIBLE, '').replace(OVERLAY_MARKS, '').replace(DASHES, '-').replace(APOSTROPHES, "'");
}

/** Cyrillic and Greek letters drawn like Latin ones (code point, Latin letter). */
const LOOKALIKE_PAIRS: readonly [number, string][] = [
  // Cyrillic capitals: А В Е К М Н О Р С Т Х У Ѕ І Ј Ү Ԁ Ԍ Ԛ Ԝ
  [0x0410, 'A'], [0x0412, 'B'], [0x0415, 'E'], [0x041a, 'K'], [0x041c, 'M'], [0x041d, 'H'], [0x041e, 'O'], [0x0420, 'P'], [0x0421, 'C'], [0x0422, 'T'],
  [0x0425, 'X'], [0x0423, 'Y'], [0x0405, 'S'], [0x0406, 'I'], [0x0408, 'J'], [0x04ae, 'Y'], [0x0500, 'D'], [0x050c, 'G'], [0x051a, 'Q'], [0x051c, 'W'],
  // Cyrillic small letters: а е к о р с у х ѕ і ј ү һ ԁ ԛ ԝ ӏ ѵ
  [0x0430, 'a'], [0x0435, 'e'], [0x043a, 'k'], [0x043e, 'o'], [0x0440, 'p'], [0x0441, 'c'], [0x0443, 'y'], [0x0445, 'x'], [0x0455, 's'], [0x0456, 'i'],
  [0x0458, 'j'], [0x04af, 'y'], [0x04bb, 'h'], [0x0501, 'd'], [0x051b, 'q'], [0x051d, 'w'], [0x04cf, 'l'], [0x0475, 'v'],
  // Latin script g
  [0x0261, 'g'],
  // Greek capitals: Α Β Ε Ζ Η Ι Κ Μ Ν Ο Ρ Τ Υ Χ
  [0x0391, 'A'], [0x0392, 'B'], [0x0395, 'E'], [0x0396, 'Z'], [0x0397, 'H'], [0x0399, 'I'], [0x039a, 'K'], [0x039c, 'M'], [0x039d, 'N'], [0x039f, 'O'],
  [0x03a1, 'P'], [0x03a4, 'T'], [0x03a5, 'Y'], [0x03a7, 'X'],
  // Greek small letters: α ε ι κ ν ο ρ τ υ χ ϲ ϳ
  [0x03b1, 'a'], [0x03b5, 'e'], [0x03b9, 'i'], [0x03ba, 'k'], [0x03bd, 'v'], [0x03bf, 'o'], [0x03c1, 'p'], [0x03c4, 't'], [0x03c5, 'u'], [0x03c7, 'x'],
  [0x03f2, 'c'], [0x03f3, 'j'],
];
const LOOKALIKES = new Map(LOOKALIKE_PAIRS.map(([code, latin]) => [String.fromCodePoint(code), latin]));
const BASIC_LATIN_LETTER = /[A-Za-z]/;
const BEYOND_LATIN = /[^\p{Script=Latin}\p{M}]/u;

/** Words that mix Latin letters with lookalikes are written in Latin letters only. */
export function latinLookalikes(value: string): string {
  return value.replace(/[\p{L}\p{M}]+/gu, (word) =>
    BASIC_LATIN_LETTER.test(word) && BEYOND_LATIN.test(word) ? Array.from(word, (c) => LOOKALIKES.get(c) ?? c).join('') : word,
  );
}

/** The text exactly as the guard reads it (and as prompts and spoken lines carry it). */
export function guardText(value: string): string {
  return latinLookalikes(normalizePresenterText(value));
}
