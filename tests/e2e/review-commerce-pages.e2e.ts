/**
 * Review: commerce pages render on a phone (360 px) and public commerce routes answer sanely.
 * Run alone: `npm run test:e2e -- review-commerce`.
 */
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, heading, openSession } from './helpers';

const account = { name: 'Cora Review', email: 'cora.review@example.test', password: 'review passphrase long', workspace: 'Commerce Review Co' };

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const { context, page } = await openSession(browser, PHONE, { label: 'review commerce' });
  const problems: string[] = [];
  try {
    await page.goto(`${baseUrl}/register`);
    await page.getByLabel('Your name').fill(account.name);
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByLabel('Workspace name').fill(account.workspace);
    await page.getByRole('button', { name: /create/i }).click();
    await page.waitForURL((url) => url.pathname === '/app');

    for (const address of ['/app/orders', '/app/orders/feed', '/app/orders?status=paid', '/app/orders?source=unlinked']) {
      const response = await page.goto(`${baseUrl}${address}`);
      check(response?.status() === 200, `${address}: HTTP ${response?.status()}`);
      const h = await heading(page);
      check(h.length > 0, `${address}: no heading`);
      await expectNoSidewaysScroll(page, `phone ${address}`);
      console.log(`  ${address}: "${h}"`);
    }

    const publicChecks: [string, number[]][] = [
      ['/order/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', [404]],
      ['/checkout/mock/ord_aaaaaaaaaaaaaaaa', [404]],
      ['/d/not-a-token', [404]],
    ];
    for (const [address, statuses] of publicChecks) {
      const response = await page.goto(`${baseUrl}${address}`);
      const status = response?.status() ?? 0;
      if (!statuses.includes(status)) problems.push(`${address}: HTTP ${status}, expected ${statuses.join('/')}`);
      await expectNoSidewaysScroll(page, `phone ${address}`);
    }

    const api = await page.request.post(`${baseUrl}/api/checkout`, {
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      data: { landingPageVersionId: 'lpv_aaaaaaaaaaaaaaaa', amountMinor: 1 },
    });
    console.log(`  POST /api/checkout unknown version: ${api.status()} ${await api.text()}`);
    const bad = await page.request.post(`${baseUrl}/api/webhooks/mock`, { headers: { 'content-type': 'application/json' }, data: '{"id":"x"}' });
    console.log(`  POST /api/webhooks/mock unsigned: ${bad.status()}`);
    if (bad.status() !== 400) problems.push(`unsigned mock webhook: HTTP ${bad.status()}`);
    const stripe = await page.request.post(`${baseUrl}/api/webhooks/stripe`, { headers: { 'content-type': 'application/json' }, data: '{"id":"x"}' });
    console.log(`  POST /api/webhooks/stripe unsigned: ${stripe.status()}`);
    if (stripe.status() !== 400) problems.push(`unsigned stripe webhook: HTTP ${stripe.status()}`);
    check(problems.length === 0, problems.join('\n'));
  } finally {
    await context.close();
  }
};

export default spec;
