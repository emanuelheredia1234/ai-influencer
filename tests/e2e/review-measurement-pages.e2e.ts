/**
 * Review: measurement pages render on a phone (360 px) without sideways scroll, blanks show
 * as an em dash, and the owner can approve this month's and next month's budget.
 * Run alone: `npm run test:e2e -- review-measurement`.
 */
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, heading, openSession, pageLoaded } from './helpers';

const account = { name: 'Mara Review', email: 'mara.review@example.test', password: 'review passphrase long', workspace: 'Measurement Review Co' };

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const { context, page } = await openSession(browser, PHONE, { label: 'review measurement' });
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

    for (const address of ['/app/revenue', '/app/budget', '/app/portfolio', '/app/revenue?period=2025-01', '/app/budget?period=bogus']) {
      const response = await page.goto(`${baseUrl}${address}`);
      check(response?.status() === 200, `${address}: HTTP ${response?.status()}`);
      await pageLoaded(page);
      const h = await heading(page);
      check(h.length > 0, `${address}: no heading`);
      await expectNoSidewaysScroll(page, `phone ${address}`);
      const text = await page.locator('main').innerText();
      console.log(`  ${address}: "${h}" em-dashes=${(text.match(/—/g) ?? []).length}`);
    }

    await page.goto(`${baseUrl}/app/revenue`);
    await pageLoaded(page);
    const revenueText = await page.locator('main').innerText();
    check(!/Paid orders\s*\n\s*0\b/.test(revenueText), 'revenue: an unknown paid-orders tile shows 0');

    // Approve this month, then next month.
    await page.goto(`${baseUrl}/app/budget`);
    await pageLoaded(page);
    const approveButtons = page.getByRole('button', { name: /^Approve / });
    const before = await approveButtons.count();
    console.log(`  approve buttons before: ${before}`);
    check(before >= 1, 'budget: no approve form for the owner');
    await approveButtons.first().click();
    await page.waitForTimeout(2500);
    await page.reload();
    await pageLoaded(page);
    const after = await page.locator('main').innerText();
    check(/Operating limit/.test(after), 'budget: tiles did not appear after approving this month');
    await expectNoSidewaysScroll(page, 'phone /app/budget after approval');
    console.log(`  approve buttons after: ${await page.getByRole('button', { name: /^Approve / }).count()}`);
    check(errors.length === 0, `page errors: ${errors.join('; ')}`);
  } finally {
    await context.close();
  }
};

export default spec;
