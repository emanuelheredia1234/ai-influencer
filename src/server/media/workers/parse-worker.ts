/**
 * Worker-thread entry for untrusted HTML pages and Word documents. Built into
 * assets/media/workers/parse-worker.mjs by ./build.ts; the calling sides are ../html.ts and
 * ../docx.ts.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { convertDocxInThread, ParseFailure } from './docx-core';
import { extractHtmlInThread } from './html-core';
import type { ParseWorkerData, ParseWorkerReply } from './protocol';

async function main(): Promise<void> {
  const data = workerData as ParseWorkerData;
  let reply: ParseWorkerReply;
  try {
    if (data.op === 'html') {
      reply = { ok: true, op: 'html', result: extractHtmlInThread(data.html, data.baseUrl, data.options) };
    } else {
      reply = { ok: true, op: 'docx', result: await convertDocxInThread(data.bytes, data.maxChars) };
    }
  } catch (error) {
    reply = {
      ok: false,
      error:
        error instanceof ParseFailure
          ? error.failure
          : {
              code: 'unreadable',
              message: data.op === 'html' ? 'This page could not be read.' : 'This Word document could not be read. It may be damaged or incomplete.',
            },
    };
  }
  parentPort?.postMessage(reply);
}

void main();
