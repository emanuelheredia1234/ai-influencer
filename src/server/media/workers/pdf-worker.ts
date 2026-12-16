/**
 * Worker-thread entry for untrusted PDFs. Built into assets/media/workers/pdf-worker.mjs by
 * ./build.ts; the calling side is ../pdf.ts.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { extractPdfInWorker, PdfFailure, renderPdfPageInWorker } from './pdf-core';
import type { PdfWorkerData, PdfWorkerReply } from './protocol';

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error('pdf-worker must run as a worker thread.');
  const data = workerData as PdfWorkerData;
  let reply: PdfWorkerReply;
  const transfer: ArrayBuffer[] = [];
  try {
    if (data.op === 'extract') {
      reply = { ok: true, op: 'extract', result: await extractPdfInWorker(data.bytes, data.assets, data.limits) };
    } else {
      const result = await renderPdfPageInWorker(data.bytes, data.assets, data.limits, data.pageNo, data.width);
      reply = { ok: true, op: 'render', result };
      transfer.push(result.png.buffer as ArrayBuffer);
    }
  } catch (error) {
    reply = {
      ok: false,
      error:
        error instanceof PdfFailure
          ? error.failure
          : { code: 'unreadable', message: 'This PDF could not be read. It may be damaged or incomplete.' },
    };
  }
  port.postMessage(reply, transfer);
}

void main();
