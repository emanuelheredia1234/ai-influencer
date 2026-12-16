/**
 * Which characters a bundled font can draw, read from the font's own character map.
 *
 * Canvas takes a missing glyph from whatever font the host happens to have, or draws an empty
 * box. Frames must look the same on every machine, so text is cleaned first: characters that
 * the chosen font lacks are replaced with a plain equivalent or left out, and the caller is
 * told which ones.
 */
import { readFileSync } from 'node:fs';
import { charClass, INVISIBLE_RANGES } from '../chars';

/** Code points covered by a TrueType/OpenType font file (cmap format 4 and 12). */
export function readFontCoverage(file: string): Set<number> {
  const b = readFileSync(file);
  const covered = new Set<number>();
  const numTables = b.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < numTables; i++) {
    const record = 12 + i * 16;
    if (b.toString('latin1', record, record + 4) === 'cmap') cmap = b.readUInt32BE(record + 8);
  }
  if (cmap < 0) return covered;

  const subtables = b.readUInt16BE(cmap + 2);
  let best = -1;
  let bestRank = -1;
  for (let i = 0; i < subtables; i++) {
    const record = cmap + 4 + i * 8;
    const platform = b.readUInt16BE(record);
    const encoding = b.readUInt16BE(record + 2);
    const offset = cmap + b.readUInt32BE(record + 4);
    const format = b.readUInt16BE(offset);
    // Prefer full Unicode (format 12), then the Windows/Unicode BMP table (format 4).
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    const rank = !unicode ? -1 : format === 12 ? 2 : format === 4 ? 1 : -1;
    if (rank > bestRank) {
      best = offset;
      bestRank = rank;
    }
  }
  if (best < 0) return covered;

  if (bestRank === 2) {
    const groups = b.readUInt32BE(best + 12);
    for (let i = 0; i < groups; i++) {
      const group = best + 16 + i * 12;
      const start = b.readUInt32BE(group);
      const end = Math.min(b.readUInt32BE(group + 4), 0x10ffff);
      for (let c = start; c <= end; c++) covered.add(c);
    }
    return covered;
  }

  const segCount = b.readUInt16BE(best + 6) / 2;
  const endCodes = best + 14;
  const startCodes = endCodes + segCount * 2 + 2;
  const idDeltas = startCodes + segCount * 2;
  const idRangeOffsets = idDeltas + segCount * 2;
  for (let i = 0; i < segCount; i++) {
    const end = b.readUInt16BE(endCodes + i * 2);
    const start = b.readUInt16BE(startCodes + i * 2);
    const delta = b.readUInt16BE(idDeltas + i * 2);
    const rangeOffset = b.readUInt16BE(idRangeOffsets + i * 2);
    if (start === 0xffff) continue;
    for (let c = start; c <= end && c < 0xffff; c++) {
      let glyph: number;
      if (rangeOffset === 0) {
        glyph = (c + delta) & 0xffff;
      } else {
        const at = idRangeOffsets + i * 2 + rangeOffset + (c - start) * 2;
        if (at + 2 > b.length) continue;
        glyph = b.readUInt16BE(at);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) covered.add(c);
    }
  }
  return covered;
}

/**
 * Plain stand-ins for characters people type that a font may lack, by code point:
 * arrows, check marks, the multiplication sign, dashes and hyphens, curly quotes, the
 * ellipsis, bullets, and the no-break spaces.
 */
const SUBSTITUTES = new Map<number, string>([
  [0x2192, '->'],
  [0x2190, '<-'],
  [0x2713, ''],
  [0x2714, ''],
  [0x2717, 'x'],
  [0x00d7, 'x'],
  [0x2212, '-'],
  [0x2010, '-'],
  [0x2011, '-'],
  [0x2012, '-'],
  [0x2013, '-'],
  [0x2014, '-'],
  [0x2019, "'"],
  [0x2018, "'"],
  [0x201c, '"'],
  [0x201d, '"'],
  [0x2026, '...'],
  [0x2022, '-'],
  [0x00b7, '-'],
  [0x00a0, ' '],
  [0x202f, ' '],
  [0x2007, ' '],
  [0x2009, ' '],
]);

/** Control codes (tab and line feed are kept) and characters that carry no glyph of their own. */
const INVISIBLE = /* @__PURE__ */ charClass([[0x00, 0x08], [0x0b, 0x1f], 0x7f, ...INVISIBLE_RANGES]);

export interface CleanedText {
  text: string;
  /** Distinct characters that could not be drawn and were left out. */
  dropped: string[];
}

export function cleanForFont(input: string, coverage: Set<number>): CleanedText {
  const dropped = new Set<string>();
  let out = '';
  for (const char of input.normalize('NFC').replace(INVISIBLE, '')) {
    const code = char.codePointAt(0)!;
    if (char === '\n' || char === ' ' || char === '\t') {
      out += char === '\t' ? ' ' : char;
      continue;
    }
    if (coverage.has(code)) {
      out += char;
      continue;
    }
    const substitute = SUBSTITUTES.get(code);
    if (substitute !== undefined && [...substitute].every((s) => coverage.has(s.codePointAt(0)!) || s === ' ')) {
      out += substitute;
      continue;
    }
    dropped.add(char);
  }
  // Removing a character can leave doubled or dangling spaces.
  out = out
    .split('\n')
    .map((line) => line.replace(/ {2,}/g, ' ').trim())
    .join('\n');
  return { text: out, dropped: [...dropped] };
}
