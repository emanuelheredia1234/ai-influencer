/**
 * The application shell, end to end, on a fresh database:
 * register → console → every navigation item on a phone and on a desktop → sign out →
 * wrong password → sign in (and no open redirect) → invite a member → accept the invitation →
 * registration closed for a second account.
 */
import type { Page } from 'playwright';
import { BOTTOM_BAR_ITEMS, MORE_ITEMS, NAV_ITEMS } from '../../src/app/(studio)/app/_shell/nav-items';
import { DESKTOP, PHONE, check, expectNoSidewaysScroll, expectPath, formError, heading, openSession } from './helpers';
import type { E2EContext } from './types';

const owner = { name: 'Dana Okafor', email: 'dana@example.test', password: 'correct horse battery', workspace: 'Monday Map Co' };
const editor = { name: 'Eli Brandt', email: 'eli@example.test', password: 'another long passphrase' };

/** Console routes that are not navigation items themselves. */
const NESTED_ROUTES = [
  '/app/products/new',
  '/app/products/prod_EXAMPLE',
  '/app/campaigns/new',
  '/app/campaigns/cmp_EXAMPLE',
  '/app/publish/accounts',
  '/app/publish/pub_EXAMPLE',
  '/app/orders/ord_EXAMPLE',
  '/app/settings/members',
  '/app/settings/connections',
];

const GENERIC_SIGN_IN_ERROR = 'That email and password do not match.';

async function signIn(page: Page, baseUrl: string, email: string, password: string, query = ''): Promise<void> {
  await page.goto(`${baseUrl}/login${query}`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** A console page is in place: heading visible, nothing wider than the screen. */
async function expectConsolePage(page: Page, pathname: string, screen: string): Promise<void> {
  await expectPath(page, pathname);
  const title = await heading(page);
  check(title.length > 0, `${screen} ${pathname}: the page has no heading.`);
  await expectNoSidewaysScroll(page, `${screen} ${pathname}`);
}

export default async function shellSpec({ baseUrl, browser }: E2EContext): Promise<void> {
  const errors: string[] = [];

  /* ── 1. First visit: the landing page's "Sign in" leads to sign-in, and the first account can register ── */
  const phone = await openSession(browser, PHONE, { label: 'phone' });
  {
    const { page } = phone;
    await page.goto(`${baseUrl}/`);
    await page.getByRole('banner').getByRole('link', { name: 'Sign in' }).click();
    await expectPath(page, '/login');
    check((await heading(page)) === 'Sign in', 'The front door did not lead to the sign-in page.');
    await expectNoSidewaysScroll(page, 'phone /login');

    await page.getByRole('link', { name: 'Create the first account' }).click();
    await expectPath(page, '/register');
    check((await heading(page)) === 'Create the first account', 'The registration page does not offer the first account.');
    await expectNoSidewaysScroll(page, 'phone /register');

    await page.getByLabel('Your name').fill(owner.name);
    await page.getByLabel('Email').fill(owner.email);
    await page.getByLabel('Password').fill(owner.password);
    await page.getByLabel('Workspace name').fill(owner.workspace);
    await page.getByRole('button', { name: 'Create account and workspace' }).click();

    await expectConsolePage(page, '/app', 'phone');
    const header = page.locator('[data-shell="mobile-header"]');
    check((await header.innerText()).includes(owner.workspace), 'The phone header does not show the workspace name.');
    check((await header.innerText()).includes('Owner'), 'The phone header does not show the signed-in role.');
    // A real workspace is not labeled as sample data, and a fresh one has nothing to attend to.
    check((await page.locator('[data-sample-banner]').count()) === 0, 'A real workspace shows the SAMPLE DATA banner.');
    check((await page.locator('[data-nav-badge]').count()) === 0, 'A fresh workspace shows an attention badge.');
  }

  /* ── 2. Every navigation item at 360 × 740: bottom bar, then the "More" sheet ── */
  {
    const { page } = phone;
    const bar = page.locator('nav[aria-label="Primary"]');
    check(await bar.isVisible(), 'The bottom tab bar is not visible on a phone.');
    check(!(await page.locator('[data-shell="sidebar"]').isVisible()), 'The sidebar is visible on a phone.');

    for (const item of BOTTOM_BAR_ITEMS) {
      await bar.locator(`a[href="${item.href}"]`).click();
      await expectConsolePage(page, item.href, 'phone');
      const current = await bar.locator('a[aria-current="page"]').getAttribute('href');
      check(current === item.href, `phone ${item.href}: the bottom bar marks ${current} as current.`);
    }

    const sheet = page.locator('dialog.sheet');
    for (const item of MORE_ITEMS) {
      await page.locator('[data-more-button]').click();
      await sheet.locator(`a[href="${item.href}"]`).waitFor({ state: 'visible' });
      await expectNoSidewaysScroll(page, `phone More sheet before ${item.href}`);
      await sheet.locator(`a[href="${item.href}"]`).click();
      await expectConsolePage(page, item.href, 'phone');
      await sheet.waitFor({ state: 'hidden' });
    }

    // The sheet's own controls: it closes on its close button and on Escape.
    await page.locator('[data-more-button]').click();
    await sheet.getByRole('button', { name: 'Close menu' }).click();
    await sheet.waitFor({ state: 'hidden' });
    await page.locator('[data-more-button]').click();
    await sheet.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });

    for (const route of NESTED_ROUTES) {
      await page.goto(`${baseUrl}${route}`);
      await expectConsolePage(page, route, 'phone');
    }

    // An address that does not exist under /app keeps the console frame around the 404.
    // It answers HTTP 404, which the browser itself logs as a failed resource load: that one
    // expected line is not an error of the page.
    const seen = phone.errors.length;
    const missing = await page.goto(`${baseUrl}/app/no-such-section`);
    check(missing?.status() === 404, `An unknown console address answered HTTP ${missing?.status()}, not 404.`);
    const expected404 = (line: string) => line.includes('/app/no-such-section: Failed to load resource') && line.includes('404');
    phone.errors.splice(seen, phone.errors.length - seen, ...phone.errors.slice(seen).filter((line) => !expected404(line)));
    check((await heading(page)) === 'Nothing here', 'An unknown console address does not show the console 404 page.');
    check(await bar.isVisible(), 'The console 404 page lost the navigation.');
  }

  /* ── 3. The same at 1280 × 800: the sidebar ── */
  const desktop = await openSession(browser, DESKTOP, { label: 'desktop', storageState: await phone.context.storageState() });
  {
    const { page } = desktop;
    await page.goto(`${baseUrl}/app`);
    await expectConsolePage(page, '/app', 'desktop');
    const sidebar = page.locator('[data-shell="sidebar"]');
    check(await sidebar.isVisible(), 'The sidebar is not visible on a desktop.');
    check(!(await page.locator('nav[aria-label="Primary"]').isVisible()), 'The bottom tab bar is visible on a desktop.');
    check((await sidebar.locator('[data-workspace-name]').innerText()).trim() === owner.workspace, 'The sidebar does not show the workspace name.');
    check((await sidebar.locator('[data-role]').innerText()).trim() === 'Owner', 'The sidebar does not show the signed-in role.');

    for (const item of NAV_ITEMS) {
      await sidebar.locator(`a[href="${item.href}"]`).click();
      await expectConsolePage(page, item.href, 'desktop');
      const current = await sidebar.locator('a[aria-current="page"]').getAttribute('href');
      check(current === item.href, `desktop ${item.href}: the sidebar marks ${current} as current.`);
    }
    for (const route of NESTED_ROUTES) {
      await page.goto(`${baseUrl}${route}`);
      await expectConsolePage(page, route, 'desktop');
    }
  }

  /* ── 4. Sign out (desktop), and the console is closed afterwards ── */
  {
    const { page } = desktop;
    await page.locator('[data-shell="sidebar"]').getByRole('button', { name: 'Sign out' }).click();
    await expectPath(page, '/login');
    await page.goto(`${baseUrl}/app/orders`);
    await expectPath(page, '/login');
    // The session was ended on the server, so the phone's copy of the cookie is dead too.
    await phone.page.goto(`${baseUrl}/app`);
    await expectPath(phone.page, '/login');
  }

  /* ── 5. Wrong credentials: one message, whether the password or the email is wrong ── */
  {
    const { page } = desktop;
    await signIn(page, baseUrl, owner.email, 'not the right password');
    const wrongPassword = await formError(page);
    check(wrongPassword === GENERIC_SIGN_IN_ERROR, `Wrong password said: "${wrongPassword}"`);
    await expectPath(page, '/login');

    await signIn(page, baseUrl, 'nobody@example.test', owner.password);
    const unknownEmail = await formError(page);
    check(unknownEmail === wrongPassword, `An unknown email said "${unknownEmail}", a wrong password "${wrongPassword}".`);
    check((await page.locator('[data-field-error]').count()) === 0, 'A failed sign-in marked a specific field.');
  }

  /* ── 6. Sign in; a `next` parameter cannot send the browser to another site ── */
  {
    const { page } = desktop;
    for (const hostile of ['https://evil.example/', '//evil.example/app', '/\\evil.example']) {
      await signIn(page, baseUrl, owner.email, owner.password, `?next=${encodeURIComponent(hostile)}`);
      await expectPath(page, '/app');
      check(new URL(page.url()).origin === baseUrl, `next=${hostile} left the site: ${page.url()}`);
      await page.locator('[data-shell="sidebar"]').getByRole('button', { name: 'Sign out' }).click();
      await expectPath(page, '/login');
    }
    await signIn(page, baseUrl, owner.email, owner.password, `?next=${encodeURIComponent('/app/orders')}`);
    await expectConsolePage(page, '/app/orders', 'desktop');
    // Signed in, the sign-in and registration pages lead back to the console.
    await page.goto(`${baseUrl}/login`);
    await expectPath(page, '/app');
    await page.goto(`${baseUrl}/register`);
    await expectPath(page, '/app');
  }

  /* ── 7. Invite a member, accept the invitation in a clean browser ── */
  let inviteLink = '';
  {
    const { page } = desktop;
    await page.goto(`${baseUrl}/app/settings/members`);
    await expectConsolePage(page, '/app/settings/members', 'desktop');

    // A bad address is refused next to the field, and what was typed stays put.
    await page.getByLabel('Email').fill('not-an-address@nowhere');
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    const fieldError = page.locator('[data-field-error="email"]');
    await fieldError.waitFor({ state: 'visible' });
    check((await fieldError.innerText()).trim() === 'Enter a valid email address.', 'The invite form did not explain the bad address.');
    check((await page.getByLabel('Email').inputValue()) === 'not-an-address@nowhere', 'The invite form lost what was typed after an error.');
    check((await page.getByLabel('Email').getAttribute('aria-invalid')) === 'true', 'The invalid field is not marked invalid.');

    await page.getByLabel('Email').fill(editor.email);
    await page.getByLabel('Role').selectOption('editor');
    await page.getByRole('button', { name: 'Create invitation link' }).click();
    const link = page.locator('[data-invite-link]');
    await link.waitFor({ state: 'visible' });
    inviteLink = (await link.innerText()).trim();
    check(inviteLink.startsWith(`${baseUrl}/invite/`), `The invitation link is not on this site: ${inviteLink}`);
    await page.getByRole('cell', { name: editor.email }).or(page.getByRole('rowheader', { name: editor.email })).first().waitFor({ state: 'visible' });
    await expectNoSidewaysScroll(page, 'desktop members with a pending invitation');
  }
  {
    // The invited person, on a phone, never signed in here before.
    const guest = await openSession(browser, PHONE, { label: 'invited' });
    const { page } = guest;
    await page.goto(inviteLink);
    check((await heading(page)) === `Join ${owner.workspace}`, 'The invitation page does not name the workspace.');
    const summary = await page.locator('main').innerText();
    check(summary.includes(editor.email), 'The invitation page does not show the invited email.');
    check(summary.includes('Editor'), 'The invitation page does not show the role.');
    await expectNoSidewaysScroll(page, 'phone /invite');

    await page.getByLabel('Your name').fill(editor.name);
    await page.getByLabel('Password').fill(editor.password);
    await page.getByRole('button', { name: 'Create account and join' }).click();
    await expectConsolePage(page, '/app', 'phone (invited)');
    const header = await page.locator('[data-shell="mobile-header"]').innerText();
    check(header.includes(owner.workspace) && header.includes('Editor'), `The invited member landed in "${header}".`);

    // An editor sees the members but cannot invite.
    await page.goto(`${baseUrl}/app/settings/members`);
    await expectConsolePage(page, '/app/settings/members', 'phone (invited)');
    check((await page.getByRole('button', { name: 'Create invitation link' }).count()) === 0, 'An editor is offered the invite form.');
    check((await page.locator('main').innerText()).includes('Only an owner can invite people'), 'An editor is not told who can invite.');

    // Sign out through the "More" sheet.
    await page.locator('[data-more-button]').click();
    await page.locator('dialog.sheet').getByRole('button', { name: 'Sign out' }).click();
    await expectPath(page, '/login');

    // The invitation worked once. Used again, or made up, it says so and offers sign-in.
    for (const url of [inviteLink, `${baseUrl}/invite/not-a-real-token`]) {
      await page.goto(url);
      check((await heading(page)) === 'This invitation cannot be used', `A spent or made-up invitation was accepted at ${url}.`);
    }

    // The new account signs in with the password it chose.
    await signIn(page, baseUrl, editor.email, editor.password);
    await expectConsolePage(page, '/app', 'phone (invited)');
    errors.push(...guest.errors);
    await guest.context.close();
  }

  /* ── 8. Registration is closed for a second account ── */
  {
    const stranger = await openSession(browser, PHONE, { label: 'stranger' });
    const { page } = stranger;
    await page.goto(`${baseUrl}/register`);
    check((await heading(page)) === 'Sign-up is closed', 'Registration is still open after the first account.');
    check((await page.locator('form').count()) === 0, 'The closed registration page still shows a form.');
    check((await page.locator('main').innerText()).includes('ALLOW_SIGNUP'), 'The closed registration page does not say how sign-up is opened.');
    await expectNoSidewaysScroll(page, 'phone /register (closed)');

    await page.goto(`${baseUrl}/login`);
    const loginText = await page.locator('main').innerText();
    check(loginText.includes('by invitation'), 'The sign-in page does not say that accounts are added by invitation.');
    check((await page.getByRole('link', { name: /Create/ }).count()) === 0, 'The sign-in page still links to registration.');
    errors.push(...stranger.errors);
    await stranger.context.close();
  }

  /* ── 9. The health endpoint the harness waited on ── */
  {
    const response = await fetch(`${baseUrl}/api/health`);
    const body = (await response.json()) as Record<string, unknown>;
    check(response.status === 200 && body.ok === true && typeof body.time === 'string', `Unexpected /api/health answer: ${JSON.stringify(body)}`);
    check(Object.keys(body).length === 2, 'The plain health check says more than { ok, time }.');
  }

  errors.push(...phone.errors, ...desktop.errors);
  await phone.context.close();
  await desktop.context.close();
  check(errors.length === 0, `The browser reported errors:\n${errors.join('\n')}`);
}
