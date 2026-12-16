/**
 * Facts from a fetched HTML page: title, description, canonical address, located text blocks
 * and price candidates. Every block and every price carries a locator a person can check.
 *
 * The page comes from the internet, so it is parsed in a worker thread with a hard time limit
 * (see ./isolate). The HTML parser's cost grows with the square of the nesting depth: a 2 MB
 * page of nested tags would otherwise hold the server's event loop for minutes.
 */
import { MediaError } from './errors';
import { runIsolated } from './isolate';
import type { HtmlExtraction, HtmlExtractOptions } from './workers/html-core';
import type { ParseWorkerData, ParseWorkerReply } from './workers/protocol';

export type { HtmlBlock, HtmlExtraction, HtmlExtractOptions } from './workers/html-core';

export interface HtmlLimits {
  /** Largest page text accepted. Default 2,500,000 characters (safeFetch stops at 2 MB by default). */
  maxHtmlChars?: number;
  /** Hard limit for parsing; the worker is terminated when it passes. Default 10 s. */
  timeoutMs?: number;
  /** V8 heap available to the worker. Default 512 MB. */
  maxHeapMb?: number;
  signal?: AbortSignal;
}

export const DEFAULT_HTML_LIMITS = { maxHtmlChars: 2_500_000, timeoutMs: 10_000, maxHeapMb: 512 } as const;

/**
 * @param html     decoded page text (see safeFetch)
 * @param baseUrl  the address the page was fetched from, after redirects; stored in every locator
 *
 * Fails with a MediaError: `too_large`, `timeout`, `unreadable` or `aborted`.
 */
export async function extractHtml(html: string, baseUrl: string, opts: HtmlExtractOptions & HtmlLimits = {}): Promise<HtmlExtraction> {
  const { maxHtmlChars = DEFAULT_HTML_LIMITS.maxHtmlChars, timeoutMs = DEFAULT_HTML_LIMITS.timeoutMs, maxHeapMb = DEFAULT_HTML_LIMITS.maxHeapMb, signal, ...options } = opts;
  if (typeof html !== 'string') throw new TypeError('html must be a string.');
  if (html.length > maxHtmlChars) {
    throw new MediaError('too_large', `The page is ${html.length.toLocaleString('en-US')} characters long. The import limit is ${maxHtmlChars.toLocaleString('en-US')}.`);
  }
  const data: ParseWorkerData = { op: 'html', html, baseUrl, options };
  const reply = await runIsolated<Extract<ParseWorkerReply, { ok: true }>>('parse-worker', data, { timeoutMs, maxHeapMb, signal, subject: 'This page' });
  if (reply.op !== 'html') throw new MediaError('unreadable', 'This page could not be read.');
  return reply.result;
}
