/**
 * DOCX → paragraphs, via mammoth. Runs inside the parse worker (see ../docx.ts): mammoth
 * unzips and walks the whole document synchronously, so an oversized or damaged file must not
 * be converted on the server's own thread.
 */
import * as cheerio from 'cheerio';
import mammoth from 'mammoth';
import type { WorkerFailure } from './protocol';

export type DocxParagraphStyle = 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'heading5' | 'heading6' | 'list_item' | 'table_cell';

export interface DocxParagraph {
  /** 0-based position in the document. */
  index: number;
  text: string;
  /** Absent for an ordinary paragraph. */
  style?: DocxParagraphStyle;
}

export interface DocxExtraction {
  paragraphs: DocxParagraph[];
  /** All paragraphs joined with blank lines. */
  text: string;
  warnings: string[];
}

export class ParseFailure extends Error {
  readonly failure: WorkerFailure;

  constructor(code: WorkerFailure['code'], message: string) {
    super(message);
    this.failure = { code, message };
  }
}

const BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,td,th';

export async function convertDocxInThread(bytes: Uint8Array, maxChars: number): Promise<DocxExtraction> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let html: Awaited<ReturnType<typeof mammoth.convertToHtml>>;
  try {
    html = await mammoth.convertToHtml(
      { buffer },
      {
        // Image bytes are not needed for text; keep them out of memory and out of the HTML.
        convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
        // Never follow links from the document to files on this machine.
        externalFileAccess: false,
      },
    );
  } catch {
    throw new ParseFailure('unreadable', 'This Word document could not be read. It may be damaged or incomplete.');
  }

  const $ = cheerio.load(html.value, { scriptingEnabled: false });
  const paragraphs: DocxParagraph[] = [];
  const warnings: string[] = [];
  let used = 0;
  let truncated = false;
  $(BLOCKS).each((_, el) => {
    if (truncated) return;
    const node = $(el);
    // A table cell or list item that wraps paragraphs is represented by those paragraphs.
    if (node.find(BLOCKS).length > 0) return;
    const text = node.text().replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (used + text.length > maxChars) {
      truncated = true;
      return;
    }
    used += text.length;
    const tag = el.tagName.toLowerCase();
    let style: DocxParagraphStyle | undefined;
    if (/^h[1-6]$/.test(tag)) style = `heading${tag[1]}` as DocxParagraphStyle;
    else if (tag === 'li' || node.parents('li').length > 0) style = 'list_item';
    else if (tag === 'td' || tag === 'th' || node.parents('td,th').length > 0) style = 'table_cell';
    paragraphs.push(style ? { index: paragraphs.length, text, style } : { index: paragraphs.length, text });
  });

  if (truncated) warnings.push(`The document has more text than the limit of ${maxChars.toLocaleString('en-US')} characters; the rest was left out.`);
  if (paragraphs.length === 0) warnings.push('No text was found in this Word document.');
  const seen = new Set<string>();
  for (const message of html.messages) {
    const line = String(message.message).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!line || seen.has(line) || seen.size >= 10) continue;
    seen.add(line);
    warnings.push(`Converter note: ${line}`);
  }

  return { paragraphs, text: paragraphs.map((p) => p.text).join('\n\n'), warnings };
}
