/**
 * The public landing page at `/`, end to end, at 360 × 800 and 1440 × 900: no sideways scroll,
 * no console errors, nothing requested from another host, its doors lead to /register (when
 * sign-up is open, with a "Create your studio" bar riding along on a phone) and /login, the
 * public sample pages it links (when the server seeds them) answer 200, "Pause animations"
 * pauses every animation, a visitor who asks for less motion gets none, the social card is a
 * 1200 × 630 PNG, a signed-in visitor who opens / lands in the console, and a browser holding a
 * dead session cookie gets the landing page back after one trip to sign-in.
 *
 * The harness starts this spec's server with SEED_DEMO=false and without ALLOW_SIGNUP: that is the
 * closed-sign-up variant without sample links ("Sign in" only, an invitation line). Against a
 * server with ALLOW_SIGNUP=true the same checks follow "Create your studio" to /register, and with
 * E2E_SEED_DEMO=1 (a server started with SEED_DEMO=true) they require the two sample links.
 */
import type { Browser, Page } from 'playwright';
import { check, expectNoSidewaysScroll, expectPath, heading, openSession } from './helpers';
import type { E2EContext } from './types';

const SIZES = [
  { width: 360, height: 800 },
  { width: 1440, height: 900 },
] as const;

const HEADLINE = 'Product in. Campaign out. Every sale traced.';
const INVITATION = 'New accounts on this studio are by invitation.';
const SAMPLE_WORKSPACES = 'read-only sample workspaces';

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The hrefs of every link whose text is exactly `label`. */
function hrefsOf(page: Page, label: string): Promise<string[]> {
  return page
    .locator('a')
    .filter({ hasText: new RegExp(`^\\s*${label}\\s*$`) })
    .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
}

/** Play states of the page's CSS animations (CSS transitions, such as a hover color fade, are not counted). */
function animationStates(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    document
      .getAnimations()
      .filter((animation) => animation instanceof CSSAnimation)
      .map((animation) => animation.playState),
  );
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes.toString('latin1', 1, 4) !== 'PNG') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

async function visitAt(browser: Browser, baseUrl: string, size: (typeof SIZES)[number], errors: string[]): Promise<void> {
  const where = `${size.width} × ${size.height}`;
  const session = await openSession(browser, size, { label: where });
  const { page } = session;
  const origin = new URL(baseUrl).host;
  const foreign: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    if (new URL(url).host !== origin) foreign.push(url);
  });

  const response = await page.goto(`${baseUrl}/`);
  check(response?.status() === 200, `${where}: / answered ${response?.status()}, not 200.`);
  await expectPath(page, '/');
  check(normalize(await heading(page)) === HEADLINE, `${where}: the landing page's heading is not "${HEADLINE}".`);
  check((await page.locator('h1').count()) === 1, `${where}: the landing page has more than one h1.`);
  await expectNoSidewaysScroll(page, `${where} /`);

  /* The doors: "Sign in" always goes to /login; "Create your studio" to /register, when it is offered. */
  const signIn = await hrefsOf(page, 'Sign in');
  const create = await hrefsOf(page, 'Create your studio');
  check(signIn.length > 0 && signIn.every((href) => href === '/login'), `${where}: "Sign in" links go to ${signIn.join(', ')}.`);
  check(create.every((href) => href === '/register'), `${where}: "Create your studio" links go to ${create.join(', ')}.`);
  if (create.length > 0) {
    check((await page.getByText(INVITATION).count()) === 0, `${where}: sign-up is open, yet the page says new accounts are by invitation.`);
    await page.locator('#top').getByRole('link', { name: 'Create your studio' }).click();
    await expectPath(page, '/register');
    const title = await heading(page);
    check(/^Create (the first|an) account$/.test(title), `${where}: "Create your studio" led to a page titled "${title}".`);
    await page.goBack();
    await expectPath(page, '/');
  } else {
    check((await page.locator('a[href="/register"]').count()) === 0, `${where}: sign-up is closed, yet the page links to /register.`);
    check((await page.getByText(INVITATION).count()) === 2, `${where}: the closed-sign-up variant does not say that new accounts are by invitation.`);
    check((await page.getByText('Bring one product').count()) === 0, `${where}: the closed-sign-up variant still invites visitors to bring a product.`);
  }

  /* On a phone with sign-up open, "Create your studio" rides along at the bottom from chapter 01 to the questions. */
  const bar = page.locator('.lp-bar');
  if (create.length > 0 && size.width < 560) {
    await page.locator('#chapter-3').scrollIntoViewIfNeeded();
    const box = await bar.boundingBox();
    check(box !== null && Math.abs(box.y + box.height - size.height) <= 2, `${where}: the "Create your studio" bar is not at the bottom of the screen in chapter 03 (${JSON.stringify(box)}).`);
    await page.evaluate(() => window.scrollTo(0, 0));
    const atTop = await bar.boundingBox();
    check(atTop === null || atTop.y >= size.height, `${where}: the "Create your studio" bar covers the first screen.`);
  } else {
    check(!(await bar.isVisible()), `${where}: the "Create your studio" bar shows where it should not.`);
  }
  await page.locator('#top').getByRole('link', { name: 'Sign in' }).first().click();
  await expectPath(page, '/login');
  check((await heading(page)) === 'Sign in', `${where}: "Sign in" did not lead to the sign-in page.`);
  await page.goBack();
  await expectPath(page, '/');

  /* Sample pages: linked only when the server seeds the sample workspaces, and then they answer. */
  const samplePaths = await page.locator('a[href^="/p/"]').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
  if (process.env.E2E_SEED_DEMO === '1') {
    // The links appear once the server has finished seeding the samples; wait for that.
    for (let tries = 0; samplePaths.length < 2 && tries < 60; tries++) {
      await page.waitForTimeout(2_000);
      await page.reload();
      samplePaths.splice(0, samplePaths.length, ...(await page.locator('a[href^="/p/"]').evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''))));
    }
    check(samplePaths.length === 2, `${where}: expected the two sample page links, found ${samplePaths.length}.`);
  } else {
    check(samplePaths.length === 0, `${where}: the server has no sample workspaces, yet the page links ${samplePaths.join(', ')}.`);
    check((await page.getByText(SAMPLE_WORKSPACES).count()) === 0, `${where}: the page mentions sample workspaces the server does not have.`);
  }
  for (const path of samplePaths) {
    const sample = await page.request.get(`${baseUrl}${path}`);
    check(sample.status() === 200, `${where}: the sample page ${path} answered ${sample.status()}.`);
  }

  /* Motion: the loops run, and "Pause animations" pauses every one of them. */
  check((await animationStates(page)).some((state) => state === 'running'), `${where}: nothing is animated on the landing page.`);
  await page.locator('label', { hasText: 'Pause animations' }).click();
  check(await page.getByLabel('Pause animations').isChecked(), `${where}: "Pause animations" did not switch on.`);
  const paused = await animationStates(page);
  check(
    paused.length > 0 && paused.every((state) => state === 'paused'),
    `${where}: after "Pause animations" some animations still play (${paused.join(', ')}).`,
  );

  check(foreign.length === 0, `${where}: the landing page requested other hosts: ${foreign.join(', ')}`);
  errors.push(...session.errors);
  await session.context.close();
}

export default async function landingSpec({ baseUrl, browser }: E2EContext): Promise<void> {
  const errors: string[] = [];

  for (const size of SIZES) await visitAt(browser, baseUrl, size, errors);

  /* Less motion: no CSS animation runs at all, and the pause switch is not offered. */
  {
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce' });
    context.setDefaultTimeout(45_000);
    const page = await context.newPage();
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`[reduced motion] console error: ${message.text()}`);
    });
    page.on('pageerror', (error) => errors.push(`[reduced motion] uncaught error: ${error.message}`));
    await page.goto(`${baseUrl}/`);
    await page.locator('main h1').waitFor();
    await page.waitForTimeout(500);
    const states = await animationStates(page);
    check(!states.includes('running'), `With reduced motion, animations still run (${states.join(', ')}).`);
    check(states.length === 0, `With reduced motion, the page still starts ${states.length} animations.`);
    check(!(await page.locator('label', { hasText: 'Pause animations' }).isVisible()), 'With reduced motion, the pause switch is still shown.');

    /* The social card: a 1200 × 630 PNG on this host. */
    const image = await page.locator('meta[property="og:image"]').first().getAttribute('content');
    check(image !== null, 'The landing page has no og:image.');
    const imageUrl = new URL(image!);
    const own = new URL(baseUrl);
    // A production server builds the URL from metadataBase (APP_URL, which the harness sets to the
    // server's own address); `next dev` always uses http://localhost:PORT for social images.
    const onThisSite =
      imageUrl.host === own.host || (process.env.E2E_SERVER !== 'start' && imageUrl.hostname === 'localhost' && imageUrl.port === own.port);
    check(onThisSite, `The og:image points at another host: ${image}`);
    const card = await page.request.get(`${baseUrl}${imageUrl.pathname}${imageUrl.search}`);
    check(card.status() === 200 && (card.headers()['content-type'] ?? '').startsWith('image/png'), `The og:image answered ${card.status()} ${card.headers()['content-type']}.`);
    const dimensions = pngSize(await card.body());
    check(dimensions?.width === 1200 && dimensions?.height === 630, `The og:image is ${JSON.stringify(dimensions)}, not 1200 × 630.`);
    const robots = await (await page.request.get(`${baseUrl}/robots.txt`)).text();
    check(/^Allow: \/$/m.test(robots) && /^Disallow: \/app$/m.test(robots), `robots.txt does not allow / and keep /app out:\n${robots}`);
    await context.close();
  }

  /* A dead session cookie: one trip through the console to sign-in drops it, and / is the landing page again. */
  {
    const visitor = await openSession(browser, { width: 360, height: 800 }, { label: 'dead cookie' });
    const { page } = visitor;
    const own = new URL(baseUrl);
    await visitor.context.addCookies([{ name: 'studio_session', value: 'a-session-the-server-never-issued', domain: own.hostname, path: '/' }]);
    await page.goto(`${baseUrl}/`);
    await expectPath(page, '/login');
    const left = (await visitor.context.cookies()).filter((cookie) => cookie.name === 'studio_session');
    check(left.length === 0, 'The dead session cookie was not dropped on the way to sign-in.');
    await page.goto(`${baseUrl}/`);
    await expectPath(page, '/');
    check(normalize(await heading(page)) === HEADLINE, 'After the dead cookie was dropped, / did not show the landing page.');
    errors.push(...visitor.errors);
    await visitor.context.close();
  }

  /* A signed-in visitor who opens / goes straight to the console. */
  {
    const visitor = await openSession(browser, { width: 1440, height: 900 }, { label: 'signed in' });
    const { page } = visitor;
    // A fresh database lets its first account register; with ALLOW_SIGNUP=true any may.
    await page.goto(`${baseUrl}/register`);
    await page.getByLabel('Your name').fill('Landing Visitor');
    await page.getByLabel('Email').fill(`landing-${Date.now()}@example.test`);
    await page.getByLabel('Password').fill('a long landing passphrase');
    await page.getByLabel('Workspace name').fill('Landing check');
    await page.getByRole('button', { name: 'Create account and workspace' }).click();
    await expectPath(page, '/app');
    await page.goto(`${baseUrl}/`);
    await expectPath(page, '/app');
    errors.push(...visitor.errors);
    await visitor.context.close();
  }

  check(errors.length === 0, `Console errors:\n${errors.join('\n')}`);
}
