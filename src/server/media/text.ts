/**
 * Located text segments. Each extractor's output is turned into `{ locator, text }[]`, the
 * shape of the `source_segments` table, so the evidence domain can store and cite text without
 * knowing how a PDF, a DOCX, a pasted note or a web page was parsed.
 *
 * Locator conventions:
 * - PDF: `{ page, line }` (1-based page; 1-based line on that page where the segment starts)
 * - DOCX: `{ section, line }` (nearest heading above; 1-based paragraph number)
 * - pasted text: `{ section, line }` (nearest "# heading" above; 1-based line number)
 * - HTML: `{ url, selector, section }` (page address; CSS path; nearest heading above)
 */
import type { Locator } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import { charClass, CONTROL_RANGES, INVISIBLE_RANGES } from './chars';
import type { DocxExtraction } from './docx';
import type { HtmlExtraction } from './html';
import type { PdfExtraction, PdfLine } from './workers/protocol';

export interface LocatedSegment {
  locator: Locator;
  text: string;
}

export interface SegmentOptions {
  /** Longer segments are split at sentence ends. Default 1,500 characters. */
  maxChars?: number;
  /** Hard cap on the number of segments returned. Default 5,000. */
  maxSegments?: number;
}

const DEFAULT_MAX_CHARS = 1500;
const DEFAULT_MAX_SEGMENTS = 5000;
export const MAX_PASTED_TEXT_CHARS = 400_000;

/** Split text longer than `maxChars`, preferring sentence ends, then spaces. */
export function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '), window.lastIndexOf('\n'));
    if (cut < maxChars * 0.4) cut = window.lastIndexOf(' ');
    if (cut < maxChars * 0.4) cut = maxChars - 1;
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

function pushSplit(out: LocatedSegment[], locator: Locator, text: string, maxChars: number): void {
  const clean = text.trim();
  if (!clean) return;
  for (const part of splitLongText(clean, maxChars)) out.push({ locator, text: part });
}

/**
 * PDF pages → segments. Consecutive lines that sit close together become one segment (a
 * heading with its paragraph, a wrapped sentence); a larger vertical gap starts a new one, so
 * table rows and list items stay separate. Pages flagged `looksScanned` contribute nothing.
 */
export function pdfSegments(doc: PdfExtraction, opts: SegmentOptions = {}): LocatedSegment[] {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const maxSegments = opts.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const out: LocatedSegment[] = [];
  for (const page of doc.pages) {
    // A scanned page is flagged for the owner, never cited: the little text it has (a page
    // stamp, a scanner footer) is not the page's content.
    if (page.looksScanned) continue;
    let block: PdfLine[] = [];
    let blockStart = 0;
    const flush = () => {
      if (block.length) pushSplit(out, { page: page.pageNo, line: blockStart + 1 }, block.map((l) => l.text).join('\n'), maxChars);
      block = [];
    };
    page.lines.forEach((line, index) => {
      const previous = block[block.length - 1];
      if (previous) {
        const gap = line.rect.y - (previous.rect.y + previous.rect.h);
        const tableRow = line.text.includes('  |  ') || previous.text.includes('  |  ');
        if (tableRow || gap > previous.rect.h * 0.75) flush();
      }
      if (!block.length) blockStart = index;
      block.push(line);
    });
    flush();
    if (out.length >= maxSegments) break;
  }
  return out.slice(0, maxSegments);
}

/** DOCX paragraphs → segments, each under the nearest heading above it. */
export function docxSegments(doc: DocxExtraction, opts: SegmentOptions = {}): LocatedSegment[] {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const maxSegments = opts.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const out: LocatedSegment[] = [];
  let section: string | undefined;
  for (const paragraph of doc.paragraphs) {
    if (paragraph.style?.startsWith('heading')) section = paragraph.text.slice(0, 200);
    const locator: Locator = section ? { section, line: paragraph.index + 1 } : { line: paragraph.index + 1 };
    pushSplit(out, locator, paragraph.text, maxChars);
    if (out.length >= maxSegments) break;
  }
  return out.slice(0, maxSegments);
}

/** Control codes (not tab or newlines) and invisible characters. Used with String.replace only. */
const CONTROLS_AND_INVISIBLE = charClass([...CONTROL_RANGES, ...INVISIBLE_RANGES]);

/** Normalize pasted text: one newline style, no control characters, no trailing spaces. */
export function normalizeText(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(CONTROLS_AND_INVISIBLE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pasted text → segments, one per paragraph (blank-line separated). A line that starts with
 * "#" is a heading: it becomes the `section` of what follows.
 */
export function textSegments(input: string, opts: SegmentOptions = {}): LocatedSegment[] {
  if (input.length > MAX_PASTED_TEXT_CHARS) {
    throw new ValidationError(`The text is ${input.length.toLocaleString('en-US')} characters long. The limit is ${MAX_PASTED_TEXT_CHARS.toLocaleString('en-US')}.`);
  }
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const maxSegments = opts.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const lines = normalizeText(input).split('\n');
  const out: LocatedSegment[] = [];
  let section: string | undefined;
  let buffer: string[] = [];
  let startLine = 1;
  const flush = () => {
    if (buffer.length) {
      const locator: Locator = section ? { section, line: startLine } : { line: startLine };
      pushSplit(out, locator, buffer.join('\n'), maxChars);
    }
    buffer = [];
  };
  lines.forEach((line, i) => {
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      flush();
      section = heading[1]!.slice(0, 200);
      out.push({ locator: { section, line: i + 1 }, text: heading[1]! });
      return;
    }
    if (!line.trim()) {
      flush();
      return;
    }
    if (!buffer.length) startLine = i + 1;
    buffer.push(line);
  });
  flush();
  return out.slice(0, maxSegments);
}

/** Web page blocks → segments. The extractor already attached a locator to every block. */
export function htmlSegments(page: HtmlExtraction, opts: SegmentOptions = {}): LocatedSegment[] {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const maxSegments = opts.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const out: LocatedSegment[] = [];
  for (const block of page.blocks) {
    pushSplit(out, block.locator, block.text, maxChars);
    if (out.length >= maxSegments) break;
  }
  return out.slice(0, maxSegments);
}
