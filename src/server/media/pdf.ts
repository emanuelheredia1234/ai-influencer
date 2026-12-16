/**
 * PDF text extraction with locators, and page images.
 *
 * Uploaded PDFs are untrusted. pdf.js parses on the thread that calls it, so a timer on the
 * calling side cannot interrupt a file that parses slowly or forever. Each call therefore runs
 * in its own worker thread with a V8 heap cap (see ./isolate); when the time limit passes, the
 * thread is terminated. The caller always gets a result or a typed MediaError, and its own
 * event loop keeps running in the meantime.
 */
import path from 'node:path';
import { MediaError } from './errors';
import { runIsolated } from './isolate';
import { pdfjsDir } from './paths';
import { sniffFile } from './sniff';
import type { PdfExtraction, PdfjsAssetDirs, PdfPageImage, PdfWorkerData, PdfWorkerLimits, PdfWorkerReply } from './workers/protocol';

export type { PdfExtraction, PdfLine, PdfPage, PdfTextSpan } from './workers/protocol';

export interface PdfLimits {
  /** Largest accepted file. Default 25 MB. */
  maxBytes?: number;
  /** Default 60. */
  maxPages?: number;
  /** Hard limit for the whole call; the worker is terminated when it passes. Default 30 s. */
  timeoutMs?: number;
  /** Text kept per page. Default 20,000 characters. */
  maxCharsPerPage?: number;
  /** V8 heap available to the worker. Default 512 MB. */
  maxHeapMb?: number;
  /** Cancels the call; the worker is terminated and the call rejects with code `aborted`. */
  signal?: AbortSignal;
}

export const DEFAULT_PDF_LIMITS = {
  maxBytes: 25 * 1024 * 1024,
  maxPages: 60,
  timeoutMs: 30_000,
  maxCharsPerPage: 20_000,
  maxHeapMb: 512,
} as const;

/** A page with fewer non-space characters than this has no usable text layer. */
const MIN_CHARS_FOR_TEXT_PAGE = 16;
/** pdf.js skips embedded images above this many pixels instead of decoding them. */
const MAX_PDF_IMAGE_PIXELS = 64 * 1024 * 1024;
/** A hostile PDF can declare a page of any size; renders above this are refused. */
const MAX_RENDER_PIXELS = 4096 * 4096;
const MAX_RENDER_WIDTH = 4096;

function assetDirs(): PdfjsAssetDirs {
  const dir = pdfjsDir();
  // pdf.js reads these with fs.readFile: plain paths with a trailing slash, not file:// URLs.
  return {
    standardFontDataUrl: path.join(dir, 'standard_fonts') + path.sep,
    cMapUrl: path.join(dir, 'cmaps') + path.sep,
    wasmUrl: path.join(dir, 'wasm') + path.sep,
    iccUrl: path.join(dir, 'iccs') + path.sep,
  };
}

function workerLimits(limits: Required<Omit<PdfLimits, 'signal'>>): PdfWorkerLimits {
  return {
    maxPages: limits.maxPages,
    maxCharsPerPage: limits.maxCharsPerPage,
    minCharsForTextPage: MIN_CHARS_FOR_TEXT_PAGE,
    maxImagePixels: MAX_PDF_IMAGE_PIXELS,
    maxRenderPixels: MAX_RENDER_PIXELS,
  };
}

function resolveLimits(limits: PdfLimits | undefined): Required<Omit<PdfLimits, 'signal'>> {
  const merged = { ...DEFAULT_PDF_LIMITS, ...Object.fromEntries(Object.entries(limits ?? {}).filter(([k, v]) => k !== 'signal' && v !== undefined)) };
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TypeError(`PDF limit ${key} must be a positive number.`);
  }
  return merged as Required<Omit<PdfLimits, 'signal'>>;
}

function checkInput(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.length === 0) throw new MediaError('unreadable', 'The file is empty.');
  if (bytes.length > maxBytes) {
    throw new MediaError('too_large', `This PDF is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB. The limit is ${Math.round(maxBytes / (1024 * 1024))} MB.`, {
      byteSize: bytes.length,
      maxBytes,
    });
  }
  const kind = sniffFile(bytes).kind;
  if (kind !== 'pdf') throw new MediaError('unreadable', 'This file is not a PDF.', { detected: kind });
}

type WorkerSuccess = Extract<PdfWorkerReply, { ok: true }>;

function runPdfWorker(data: PdfWorkerData, limits: Required<Omit<PdfLimits, 'signal'>>, signal: AbortSignal | undefined): Promise<WorkerSuccess> {
  return runIsolated<WorkerSuccess>('pdf-worker', data, {
    timeoutMs: limits.timeoutMs,
    maxHeapMb: limits.maxHeapMb,
    signal,
    // The bytes were copied for this call; hand the copy over instead of cloning it again.
    transfer: [data.bytes.buffer as ArrayBuffer],
    subject: 'This PDF',
  });
}

/**
 * Text of every page with line positions. Never throws anything but a MediaError for a bad
 * file: `encrypted`, `unreadable`, `too_large`, `too_many_pages` or `timeout`.
 *
 * Pages with almost no text that paint an image are flagged `looksScanned`; their text is left
 * empty rather than guessed.
 */
export async function extractPdf(bytes: Uint8Array, limits?: PdfLimits): Promise<PdfExtraction> {
  const resolved = resolveLimits(limits);
  checkInput(bytes, resolved.maxBytes);
  const reply = await runPdfWorker(
    { op: 'extract', bytes: new Uint8Array(bytes), assets: assetDirs(), limits: workerLimits(resolved) },
    resolved,
    limits?.signal,
  );
  if (reply.op !== 'extract') throw new MediaError('unreadable', 'This PDF could not be read. It may be damaged or incomplete.');
  return reply.result;
}

export interface RenderedPdfPage {
  png: Buffer;
  width: number;
  height: number;
}

/**
 * One page as a PNG, `width` pixels wide (default 1080). Runs in the same isolated worker as
 * extraction and fails with the same MediaError codes.
 */
export async function renderPdfPage(bytes: Uint8Array, pageNo: number, opts: { width?: number } & PdfLimits = {}): Promise<RenderedPdfPage> {
  const { width = 1080, ...limits } = opts;
  if (!Number.isInteger(pageNo) || pageNo < 1) throw new TypeError('pageNo must be a whole number starting at 1.');
  if (!Number.isFinite(width) || width < 16 || width > MAX_RENDER_WIDTH) {
    throw new TypeError(`width must be between 16 and ${MAX_RENDER_WIDTH} pixels.`);
  }
  const resolved = resolveLimits(limits);
  checkInput(bytes, resolved.maxBytes);
  const reply = await runPdfWorker(
    { op: 'render', bytes: new Uint8Array(bytes), assets: assetDirs(), limits: workerLimits(resolved), pageNo, width: Math.round(width) },
    resolved,
    limits.signal,
  );
  if (reply.op !== 'render') throw new MediaError('unreadable', 'This PDF could not be read. It may be damaged or incomplete.');
  const image: PdfPageImage = reply.result;
  return { png: Buffer.from(image.png.buffer, image.png.byteOffset, image.png.byteLength), width: image.width, height: image.height };
}
