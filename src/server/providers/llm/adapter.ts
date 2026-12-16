import type { z } from 'zod';
import type { LlmProviderId } from './errors';
import type { LlmDocument } from './prompt';

/** One provider round trip. Parsing and validation happen in `generateJson`, not here. */
export interface ProviderCallInput {
  /** Trusted system text, WITHOUT the untrusted-data clause (the adapter adds it). */
  system: string;
  documents: readonly LlmDocument[];
  /** Trusted instruction, placed after the documents. */
  instruction: string;
  schema: z.ZodType;
  maxOutputTokens: number;
  /** Caller cancellation. Timeouts are the adapter's business. */
  signal?: AbortSignal;
}

export interface ProviderCallResult {
  /**
   * - `complete`: `text` holds the answer (still to be parsed).
   * - `refused`: model refusal or provider safety block; `text` is ignored.
   * - `truncated`: the output cap was hit; `text` is ignored.
   */
  outcome: 'complete' | 'refused' | 'truncated';
  /** Short reason in our own words (refusal category, finish reason). */
  outcomeDetail: string | null;
  text: string;
  /** What the provider reports as having served the request. */
  modelVersion: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  requestId: string | null;
}

export interface LlmAdapter {
  readonly provider: Exclude<LlmProviderId, 'simulator'>;
  readonly model: string;
  /** Throws LlmError for transport and HTTP failures (after its own single retry). */
  call(input: ProviderCallInput): Promise<ProviderCallResult>;
}

export type FetchLike = typeof fetch;
export type SleepLike = (ms: number, signal?: AbortSignal) => Promise<void>;

export const DEFAULT_TIMEOUT_MS = 60_000;

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** Backoff before the single retry: 500–1000 ms. */
export function retryDelayMs(): number {
  return 500 + Math.floor(Math.random() * 500);
}
