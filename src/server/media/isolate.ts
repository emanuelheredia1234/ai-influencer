/**
 * Runs one parsing job in its own worker thread with a hard time limit and a V8 heap cap.
 *
 * Why: the PDF, DOCX and HTML parsers run synchronously on whatever thread calls them. A file
 * or page built to be slow (a few kilobytes that inflate into millions of operators, markup
 * nested a hundred thousand levels deep) would block the server's event loop, and a timer on
 * the same thread cannot interrupt it. Terminating a worker thread can. The caller always gets
 * a result or a typed MediaError, and keeps serving other requests in the meantime.
 */
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { MediaError } from './errors';
import { workerFile } from './paths';
import type { WorkerFailure } from './workers/protocol';

export interface IsolateOptions {
  /** Hard limit; the worker is terminated when it passes. */
  timeoutMs: number;
  /** V8 old-generation heap available to the worker, in MB. */
  maxHeapMb: number;
  signal?: AbortSignal;
  /** Buffers to hand over to the worker instead of copying them. */
  transfer?: ArrayBuffer[];
  /** How messages name the input: "This PDF", "This Word document", "This page". */
  subject: string;
}

type Reply<Ok> = Ok | { ok: false; error: WorkerFailure };

const seconds = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} ${Math.round(ms / 1000) === 1 ? 'second' : 'seconds'}` : `${ms} ms`);

export function runIsolated<Ok extends { ok: true }>(worker: 'pdf-worker' | 'parse-worker', workerData: unknown, opts: IsolateOptions): Promise<Ok> {
  const file = workerFile(worker);
  if (!existsSync(file)) {
    throw new Error(`Worker file is missing: ${file}. Build it with "npx tsx src/server/media/workers/build.ts".`);
  }
  const cancelled = () => new MediaError('aborted', `Reading ${opts.subject.charAt(0).toLowerCase()}${opts.subject.slice(1)} was cancelled.`);
  const unreadable = (detail?: string) =>
    new MediaError('unreadable', `${opts.subject} could not be read. It may be damaged or incomplete.`, detail ? { detail: detail.slice(0, 300) } : undefined);
  if (opts.signal?.aborted) return Promise.reject(cancelled());

  return new Promise<Ok>((resolve, reject) => {
    const thread = new Worker(file, {
      workerData,
      transferList: opts.transfer ?? [],
      // V8 heap only. Native memory (canvas pixels) is bounded by pixel caps in the jobs themselves.
      resourceLimits: { maxOldGenerationSizeMb: opts.maxHeapMb, maxYoungGenerationSizeMb: 64 },
      // Nothing a document makes a parser print reaches the application log.
      stdout: true,
      stderr: true,
    });
    thread.stdout.resume();
    thread.stderr.resume();

    let settled = false;
    const finish = (error: Error | null, value?: Ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void thread.terminate();
      if (error) reject(error);
      else resolve(value as Ok);
    };
    const timer = setTimeout(
      () => finish(new MediaError('timeout', `${opts.subject} took longer than ${seconds(opts.timeoutMs)} to read, so reading was stopped.`, { timeoutMs: opts.timeoutMs })),
      opts.timeoutMs,
    );
    const onAbort = () => finish(cancelled());
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    thread.once('message', (reply: Reply<Ok>) => {
      if (reply.ok) finish(null, reply);
      else finish(new MediaError(reply.error.code, reply.error.message, reply.error.detail ? { detail: reply.error.detail } : undefined));
    });
    thread.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') finish(new MediaError('too_large', `${opts.subject} needs more memory to read than the limit allows.`));
      else finish(unreadable(String(error.message)));
    });
    thread.once('exit', () => finish(unreadable()));
  });
}
