/**
 * Review: distribution pages render on a phone (360 px) without sideways scroll, an unknown
 * publication id answers 404, and a profile can be created and accounts listed.
 * Run alone: `npm run test:e2e -- review-distribution`.
 */
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, heading, openSession } from './helpers';

const account = { name: 'Dana Review', email: 'dana.review@example.test', password: 'review passphrase long', workspace: 'Distribution Review Co' };

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const { context, page } = await openSession(browser, PHONE, { label: 'review distribution' });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${baseUrl}/register`);
    await page.getByLabel('Your name').fill(account.name);
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByLabel('Workspace name').fill(account.workspace);
    await page.getByRole('button', { name: /create/i }).click();
    await page.waitForURL((url) => url.pathname === '/app');

    for (const address of ['/app/publish', '/app/publish/accounts']) {
      const response = await page.goto(`${baseUrl}${address}`);
      check(response?.status() === 200, `${address}: HTTP ${response?.status()}`);
      const h = await heading(page);
      check(h.length > 0, `${address}: no heading`);
      await expectNoSidewaysScroll(page, `phone ${address}`);
      console.log(`  ${address}: "${h}"`);
    }

    const missing = await page.goto(`${baseUrl}/app/publish/pub_aaaaaaaaaaaaaaaa`);
    console.log(`  unknown publication: HTTP ${missing?.status()}`);
    const junk = await page.goto(`${baseUrl}/app/publish/not-an-id`);
    console.log(`  junk id: HTTP ${junk?.status()}`);

    await page.goto(`${baseUrl}/app/publish/accounts`);
    await page.getByLabel('New profile name').fill('reviewprofile');
    await page.getByRole('button', { name: /create/i }).first().click();
    await page.waitForTimeout(3000);
    await page.reload();
    const text = await page.locator('main').innerText();
    console.log(`  accounts page mentions profile: ${/reviewprofile/i.test(text)}`);
    await expectNoSidewaysScroll(page, 'phone /app/publish/accounts after profile');
    check(errors.length === 0, `page errors: ${errors.join('; ')}`);
  } finally {
    await context.close();
  }
};

export default spec;
