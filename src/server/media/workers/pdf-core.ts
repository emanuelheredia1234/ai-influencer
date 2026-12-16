/**
 * PDF text extraction and page rendering on pdf.js. This module runs inside the PDF worker
 * thread only (see ../pdf.ts for the reason): pdf.js parses on the thread that calls it, so
 * the only real time limit is terminating that thread.
 *
 * Facts this code depends on (pdfjs-dist 6, legacy build, Node 22):
 * - No worker setup: pdf.js loads its own worker module on the calling thread.
 * - `getDocument({ data })` detaches the buffer it is given, so it always gets a copy.
 * - The asset options are filesystem paths with a trailing slash, not file:// URLs.
 * - `getTextContent()` returns items in drawing order; lines are rebuilt from coordinates.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  PdfExtraction,
  PdfjsAssetDirs,
  PdfLine,
  PdfPage,
  PdfPageImage,
  PdfTextSpan,
  PdfWorkerLimits,
  WorkerFailure,
} from './protocol';

type Pdfjs = typeof import('pdfjs-dist');

/** A failure with a code the calling thread turns into a MediaError. */
export class PdfFailure extends Error {
  readonly failure: WorkerFailure;

  constructor(code: WorkerFailure['code'], message: string) {
    super(message);
    this.failure = { code, message };
  }
}

let pdfjsPromise: Promise<Pdfjs> | undefined;

function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs') as Promise<Pdfjs>;
  return pdfjsPromise;
}

async function openDocument(pdfjs: Pdfjs, bytes: Uint8Array, assets: PdfjsAssetDirs, limits: PdfWorkerLimits): Promise<PDFDocumentProxy> {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    ...assets,
    cMapPacked: true,
    // Never depend on fonts installed on the host. (pdf.js 6 has no code-evaluation path left:
    // the old isEvalSupported switch is gone.)
    useSystemFonts: false,
    disableFontFace: true,
    enableXfa: false,
    stopAtErrors: false,
    maxImageSize: limits.maxImagePixels,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  try {
    return await task.promise;
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === 'PasswordException') {
      throw new PdfFailure('encrypted', 'This PDF is password-protected. Remove the password and upload it again.');
    }
    throw new PdfFailure('unreadable', 'This PDF could not be read. It may be damaged or incomplete.');
  }
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));
const round = (n: number): number => Math.round(n * 100000) / 100000;

interface Part {
  x: number;
  width: number;
  text: string;
}

interface Row {
  /** Baseline, in points from the top of the page. */
  y: number;
  size: number;
  parts: Part[];
}

/** Regroup pdf.js text items into visual lines: top to bottom, then left to right. */
function itemsToLines(pdfjs: Pdfjs, items: readonly unknown[], viewportTransform: number[], pageWidth: number, pageHeight: number): PdfLine[] {
  const rows: Row[] = [];
  for (const raw of items) {
    const item = raw as { str?: unknown; transform?: unknown; width?: unknown; height?: unknown };
    if (typeof item.str !== 'string' || !item.str.trim() || !Array.isArray(item.transform)) continue;
    // Into viewport space: origin top-left, y down, page rotation and box offsets applied.
    const m = pdfjs.Util.transform(viewportTransform, item.transform as number[]) as number[];
    const x = Number(m[4]);
    const y = Number(m[5]);
    const size = Math.hypot(Number(m[2]), Number(m[3])) || Number(item.height) || 10;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const width = Number.isFinite(Number(item.width)) ? Number(item.width) : 0;
    let row = rows.find((r) => Math.abs(r.y - y) <= Math.max(2, size * 0.35));
    if (!row) {
      row = { y, size, parts: [] };
      rows.push(row);
    }
    row.parts.push({ x, width, text: item.str });
  }
  rows.sort((a, b) => a.y - b.y);

  const rect = (x: number, top: number, w: number, h: number) => ({
    x: round(clamp01(x / pageWidth)),
    y: round(clamp01(top / pageHeight)),
    w: round(clamp01(w / pageWidth)),
    h: round(clamp01(h / pageHeight)),
  });

  const lines: PdfLine[] = [];
  for (const row of rows) {
    row.parts.sort((a, b) => a.x - b.x);
    let text = '';
    let previousEnd: number | null = null;
    for (const part of row.parts) {
      if (previousEnd !== null && !text.endsWith(' ') && !part.text.startsWith(' ')) {
        const gap = part.x - previousEnd;
        // A wide gap is a column boundary; mark it so table rows stay readable as one line.
        if (gap > row.size * 2) text += '  |  ';
        else if (gap > row.size * 0.25) text += ' ';
      }
      text += part.text;
      previousEnd = part.x + part.width;
    }
    const first = row.parts[0];
    if (!first) continue;
    const left = first.x;
    const right = Math.max(...row.parts.map((p) => p.x + p.width));
    const top = row.y - row.size;
    const height = row.size * 1.25;
    const spans: PdfTextSpan[] = row.parts.map((p) => ({ text: p.text.trim(), rect: rect(p.x, top, p.width, height) }));
    lines.push({ text: text.replace(/\s+$/, '').replace(/^\s+/, ''), rect: rect(left, top, right - left, height), spans });
  }
  return lines;
}

function describePages(pageNos: number[]): string {
  if (pageNos.length === 1) return `Page ${pageNos[0]}`;
  if (pageNos.length <= 6) return `Pages ${pageNos.slice(0, -1).join(', ')} and ${pageNos[pageNos.length - 1]}`;
  return `${pageNos.length} pages (${pageNos.slice(0, 5).join(', ')}, …)`;
}

function cleanMeta(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 300);
  return text || undefined;
}

export async function extractPdfInWorker(bytes: Uint8Array, assets: PdfjsAssetDirs, limits: PdfWorkerLimits): Promise<PdfExtraction> {
  const pdfjs = await loadPdfjs();
  const doc = await openDocument(pdfjs, bytes, assets, limits);
  try {
    const pageCount = doc.numPages;
    if (pageCount < 1) throw new PdfFailure('unreadable', 'This PDF has no pages.');
    if (pageCount > limits.maxPages) {
      throw new PdfFailure('too_many_pages', `This PDF has ${pageCount} pages. The limit is ${limits.maxPages}.`);
    }

    const metadata = await doc.getMetadata().catch(() => null);
    const info = (metadata?.info ?? {}) as Record<string, unknown>;
    const encrypted = Boolean(info.EncryptFilterName);

    const imageOps = new Set<number>([
      pdfjs.OPS.paintImageXObject,
      pdfjs.OPS.paintInlineImageXObject,
      pdfjs.OPS.paintImageXObjectRepeat,
      pdfjs.OPS.paintImageMaskXObject,
    ]);

    const pages: PdfPage[] = [];
    const warnings: string[] = [];
    const failed: number[] = [];
    const cut: number[] = [];
    const scanned: number[] = [];
    const empty: number[] = [];

    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      let text = '';
      let lines: PdfLine[] = [];
      let imageCount = 0;
      let widthPt = 0;
      let heightPt = 0;
      let readable = true;
      try {
        const page = await doc.getPage(pageNo);
        const viewport = page.getViewport({ scale: 1 });
        widthPt = viewport.width;
        heightPt = viewport.height;
        const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
        lines = itemsToLines(pdfjs, content.items, viewport.transform as number[], viewport.width, viewport.height);
        text = lines.map((l) => l.text).join('\n');
        if (text.length > limits.maxCharsPerPage) {
          // Keep whole lines so every stored line still has its locator.
          let used = 0;
          let keep = 0;
          for (const line of lines) {
            if (used + line.text.length + 1 > limits.maxCharsPerPage) break;
            used += line.text.length + 1;
            keep++;
          }
          lines = lines.slice(0, keep);
          text = lines.map((l) => l.text).join('\n');
          cut.push(pageNo);
        }
        if (text.replace(/\s+/g, '').length < limits.minCharsForTextPage) {
          // Only for pages without text: tell a scanned page from a blank one.
          const ops = await page.getOperatorList();
          imageCount = ops.fnArray.filter((fn) => imageOps.has(fn)).length;
        }
        page.cleanup();
      } catch (error) {
        if (error instanceof PdfFailure) throw error;
        readable = false;
        failed.push(pageNo);
      }
      const charCount = text.replace(/\s+/g, '').length;
      const hasText = charCount >= limits.minCharsForTextPage;
      const looksScanned = readable && !hasText && imageCount > 0;
      if (looksScanned) scanned.push(pageNo);
      else if (readable && !hasText) empty.push(pageNo);
      pages.push({
        pageNo,
        text,
        lines,
        charCount,
        looksScanned,
        widthPt: Math.round(widthPt * 10) / 10,
        heightPt: Math.round(heightPt * 10) / 10,
      });
    }

    const textPages = pages.filter((p) => p.charCount >= limits.minCharsForTextPage).length;
    const looksScanned = scanned.length > 0 && (pageCount - textPages) / pageCount >= 0.8;

    if (scanned.length) {
      warnings.push(
        `${describePages(scanned)} ${scanned.length === 1 ? 'has' : 'have'} no readable text and ${scanned.length === 1 ? 'looks like a scan' : 'look like scans'}. ` +
          'Run text recognition or review the content by hand; nothing was read from the image.',
      );
    }
    if (empty.length && empty.length === pageCount) warnings.push('No text was found in this PDF.');
    if (failed.length) warnings.push(`${describePages(failed)} could not be read and ${failed.length === 1 ? 'was' : 'were'} skipped.`);
    if (cut.length) warnings.push(`${describePages(cut)} had more text than the limit of ${limits.maxCharsPerPage} characters; the rest was left out.`);
    if (encrypted) warnings.push('This PDF carries copy or print restrictions set by its author. The text was still readable.');

    return {
      pageCount,
      pages,
      meta: { title: cleanMeta(info.Title), author: cleanMeta(info.Author), encrypted },
      looksScanned,
      warnings,
    };
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}

interface NodeCanvas {
  encode(format: 'png'): Promise<Uint8Array>;
}

export async function renderPdfPageInWorker(
  bytes: Uint8Array,
  assets: PdfjsAssetDirs,
  limits: PdfWorkerLimits,
  pageNo: number,
  width: number,
): Promise<PdfPageImage> {
  const pdfjs = await loadPdfjs();
  const doc = await openDocument(pdfjs, bytes, assets, limits);
  try {
    if (doc.numPages > limits.maxPages) {
      throw new PdfFailure('too_many_pages', `This PDF has ${doc.numPages} pages. The limit is ${limits.maxPages}.`);
    }
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > doc.numPages) {
      throw new PdfFailure('unreadable', `This PDF has no page ${pageNo}. It has ${doc.numPages} ${doc.numPages === 1 ? 'page' : 'pages'}.`);
    }
    const page = await doc.getPage(pageNo);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / base.width });
    const w = Math.round(viewport.width);
    const h = Math.round(viewport.height);
    if (w < 1 || h < 1 || w * h > limits.maxRenderPixels) {
      throw new PdfFailure('too_large', `Page ${pageNo} would render at ${w} x ${h} pixels, which is over the limit.`);
    }
    // pdf.js ships a canvas factory backed by @napi-rs/canvas when it runs in Node.
    const factory = doc.canvasFactory as { create(w: number, h: number): { canvas: NodeCanvas; context: unknown } };
    const { canvas, context } = factory.create(w, h);
    try {
      await page.render({
        canvas: null,
        canvasContext: context as CanvasRenderingContext2D,
        viewport,
        background: 'rgb(255,255,255)',
        intent: 'print',
      }).promise;
    } catch {
      throw new PdfFailure('unreadable', `Page ${pageNo} of this PDF could not be drawn.`);
    }
    page.cleanup();
    const png = await canvas.encode('png');
    return { png: new Uint8Array(png), width: w, height: h };
  } finally {
    await doc.loadingTask.destroy().catch(() => undefined);
  }
}
