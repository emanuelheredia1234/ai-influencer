/**
 * DOCX → paragraphs with light structure (headings, list items, table cells).
 *
 * Checked here, before anything is inflated: file size, that the bytes are a Word document,
 * and what the zip directory says the archive expands to. The conversion itself (mammoth) then
 * runs in a worker thread with a hard time limit and a heap cap (see ./isolate), because it
 * unzips and walks the whole document synchronously.
 */
import { unzipSync } from 'fflate';
import { MediaError } from './errors';
import { runIsolated } from './isolate';
import { sniffFile } from './sniff';
import type { DocxExtraction } from './workers/docx-core';
import type { ParseWorkerData, ParseWorkerReply } from './workers/protocol';

export type { DocxExtraction, DocxParagraph, DocxParagraphStyle } from './workers/docx-core';

export interface DocxLimits {
  /** Largest accepted file. Default 15 MB. */
  maxBytes?: number;
  /** Most entries allowed in the archive. Default 2,000. */
  maxEntries?: number;
  /** Largest total size after decompression. Default 80 MB. */
  maxUncompressedBytes?: number;
  /** Largest `word/document.xml` after decompression. Default 20 MB. */
  maxDocumentXmlBytes?: number;
  /** Text kept in total. Default 400,000 characters. */
  maxChars?: number;
  /** Hard limit for the conversion; the worker is terminated when it passes. Default 20 s. */
  timeoutMs?: number;
  /** V8 heap available to the worker. Default 512 MB. */
  maxHeapMb?: number;
  signal?: AbortSignal;
}

export const DEFAULT_DOCX_LIMITS = {
  maxBytes: 15 * 1024 * 1024,
  maxEntries: 2000,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxDocumentXmlBytes: 20 * 1024 * 1024,
  maxChars: 400_000,
  timeoutMs: 20_000,
  maxHeapMb: 512,
} as const;

/** Fails with a MediaError: `too_large`, `unreadable`, `timeout` or `aborted`. */
export async function extractDocx(bytes: Uint8Array, limits: DocxLimits = {}): Promise<DocxExtraction> {
  const { signal, ...numbers } = limits;
  const L = { ...DEFAULT_DOCX_LIMITS, ...Object.fromEntries(Object.entries(numbers).filter(([, v]) => v !== undefined)) };
  if (bytes.length === 0) throw new MediaError('unreadable', 'The file is empty.');
  if (bytes.length > L.maxBytes) {
    throw new MediaError('too_large', `This document is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB. The limit is ${Math.round(L.maxBytes / (1024 * 1024))} MB.`);
  }
  const sniffed = sniffFile(bytes);
  if (sniffed.kind !== 'docx') {
    const hint = sniffed.detail === 'legacy Office file' ? ' Older .doc files are not supported: save it as .docx or PDF.' : '';
    throw new MediaError('unreadable', `This file is not a Word document (.docx).${hint}`, { detected: sniffed.kind });
  }

  // Read the zip directory only: the filter returns false, so nothing is inflated here.
  let entries = 0;
  let total = 0;
  let documentXml = 0;
  try {
    unzipSync(bytes, {
      filter: (file) => {
        entries++;
        total += file.originalSize;
        if (file.name === 'word/document.xml') documentXml = file.originalSize;
        return false;
      },
    });
  } catch {
    throw new MediaError('unreadable', 'This Word document could not be opened. It may be damaged or incomplete.');
  }
  if (entries > L.maxEntries || total > L.maxUncompressedBytes || documentXml > L.maxDocumentXmlBytes) {
    throw new MediaError('too_large', 'This Word document expands to more data than the limit allows.');
  }

  const copy = new Uint8Array(bytes);
  const data: ParseWorkerData = { op: 'docx', bytes: copy, maxChars: L.maxChars };
  const reply = await runIsolated<Extract<ParseWorkerReply, { ok: true }>>('parse-worker', data, {
    timeoutMs: L.timeoutMs,
    maxHeapMb: L.maxHeapMb,
    signal,
    transfer: [copy.buffer as ArrayBuffer],
    subject: 'This Word document',
  });
  if (reply.op !== 'docx') throw new MediaError('unreadable', 'This Word document could not be read. It may be damaged or incomplete.');
  return reply.result;
}
