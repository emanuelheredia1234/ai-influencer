/**
 * The one way the evidence domain reads a web page: `safeFetch` from the media library
 * (public addresses only, size and time caps, optional host allowlist). Tests swap in a
 * stand-in through `setPageFetcherForTests`, which refuses to work outside a test run.
 */
import { safeFetch, type SafeFetchOptions, type SafeFetchResult } from '@/server/media';

export type PageFetcher = (url: string, opts: SafeFetchOptions) => Promise<SafeFetchResult>;

const ref = globalThis as unknown as { __evidencePageFetcher?: PageFetcher | null };

export function pageFetcher(): PageFetcher {
  return ref.__evidencePageFetcher ?? safeFetch;
}

/** Replace the fetcher in tests; pass null to restore `safeFetch`. */
export function setPageFetcherForTests(fetcher: PageFetcher | null): void {
  if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
    throw new Error('setPageFetcherForTests can only be used in a test run.');
  }
  ref.__evidencePageFetcher = fetcher;
}
