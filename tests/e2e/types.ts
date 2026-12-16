import type { Browser } from 'playwright';

/** What every spec receives. */
export interface E2EContext {
  /** Origin of the app under test, without a trailing slash, e.g. `http://127.0.0.1:41873`. */
  baseUrl: string;
  /** One Chromium for the whole run. Specs open their own contexts and close them. */
  browser: Browser;
}

/** A spec file (`*.e2e.ts`) default-exports one of these. Throw to fail. */
export type E2ESpec = (context: E2EContext) => Promise<void>;
