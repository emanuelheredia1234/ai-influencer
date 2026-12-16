import type { Browser, BrowserContext, Page } from 'playwright';

export const PHONE = { width: 360, height: 740 } as const;
export const DESKTOP = { width: 1280, height: 800 } as const;

const HIDE_DEV_INDICATOR = `
  (function () {
    var style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none !important; }';
    function add() { (document.head || document.documentElement).appendChild(style); }
    if (document.head) add(); else document.addEventListener('DOMContentLoaded', add);
  })();
`;

export interface Session {
  context: BrowserContext;
  page: Page;
  /** Console errors and uncaught page errors seen so far in this context. */
  errors: string[];
}

/**
 * Open a browser context at a given size and watch it for errors. Pass `storageState` to
 * carry cookies over from another context (the same signed-in user on another screen).
 */
export async function openSession(
  browser: Browser,
  viewport: { width: number; height: number },
  opts: { label: string; storageState?: Awaited<ReturnType<BrowserContext['storageState']>> },
): Promise<Session> {
  const context = await browser.newContext({ viewport, storageState: opts.storageState });
  // First visits compile the route in development; allow for that.
  context.setDefaultTimeout(45_000);
  context.setDefaultNavigationTimeout(60_000);
  // The Next.js development indicator floats over the bottom-left corner, on top of the
  // phone's tab bar. It is not part of the app, so it is taken out of the way. The script is
  // passed as text: a function would be re-serialized by the TypeScript runner with helper
  // calls the browser does not have.
  await context.addInitScript({ content: HIDE_DEV_INDICATOR });
  const errors: string[] = [];
  const watch = (page: Page) => {
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`[${opts.label}] console error on ${page.url()}: ${message.text()}`);
    });
    page.on('pageerror', (error) => errors.push(`[${opts.label}] uncaught error on ${page.url()}: ${error.message}`));
  };
  context.on('page', watch);
  const page = await context.newPage();
  return { context, page, errors };
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Fail when the page is wider than the screen, i.e. it scrolls sideways. */
export async function expectNoSidewaysScroll(page: Page, where: string): Promise<void> {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }));
  check(size.content <= size.screen, `${where}: the page is ${size.content}px wide on a ${size.screen}px screen (sideways scroll).`);
}

/**
 * Wait until the page itself stands in `main`, not the console's loading skeleton: the load
 * event can come while a page's data is still streaming in.
 */
export async function pageLoaded(page: Page): Promise<void> {
  await page.locator('main').first().waitFor({ state: 'visible' });
  await page.locator('main [role="status"][aria-busy="true"]').first().waitFor({ state: 'detached' });
}

/** Wait until the app is on `pathname`, whatever the query string. */
export async function expectPath(page: Page, pathname: string): Promise<void> {
  await page.waitForURL((url) => url.pathname === pathname);
}

/** The text of the page's main heading, once it is there. */
export async function heading(page: Page): Promise<string> {
  const h1 = page.locator('main h1').first();
  await h1.waitFor({ state: 'visible' });
  return (await h1.innerText()).trim();
}

/** The message of the form-level error, once it is shown. */
export async function formError(page: Page): Promise<string> {
  const box = page.locator('[data-form-error]').first();
  await box.waitFor({ state: 'visible' });
  return (await box.innerText()).trim();
}
