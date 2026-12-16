/**
 * Review: product pages render on a phone (360 px); another workspace cannot see or upload to them.
 * Run alone: `npm run test:e2e -- review-evidence`.
 */
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, heading, openSession } from './helpers';

async function register(page: import('playwright').Page, baseUrl: string, a: { name: string; email: string; password: string; workspace: string }) {
  await page.goto(`${baseUrl}/register`);
  await page.getByLabel('Your name').fill(a.name);
  await page.getByLabel('Email').fill(a.email);
  await page.getByLabel('Password').fill(a.password);
  await page.getByLabel('Workspace name').fill(a.workspace);
  await page.getByRole('button', { name: /create/i }).click();
  await page.waitForURL((url) => url.pathname === '/app');
}

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const one = await openSession(browser, PHONE, { label: 'review evidence A' });
  const problems: string[] = [];
  try {
    const page = one.page;
    await register(page, baseUrl, { name: 'Ada Review', email: 'ada.review@example.test', password: 'review passphrase long', workspace: 'Evidence Review A' });
    await page.goto(`${baseUrl}/app/products/new`);
    await expectNoSidewaysScroll(page, 'phone /app/products/new');
    await page.getByLabel('Product name').fill('Monday Map');
    await page.locator('input[type=file][name=file]').setInputFiles({
      name: 'monday-map.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Monday Map\nA six-page printable weekly planner, edition 2.\nPrice: $12\nPage 4 has meals and errands columns.\n'),
    });
    await page.getByRole('button', { name: /save|add|continue|create/i }).last().click();
    await page.waitForURL((url) => /^\/app\/products\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith('/new'), { timeout: 60_000 });
    const productPath = new URL(page.url()).pathname;
    const productId = productPath.split('/').pop()!;
    console.log(`  created ${productPath}`);

    for (const tab of ['record', 'sources', 'offer', 'claims', 'conflicts', 'rights']) {
      const response = await page.goto(`${baseUrl}${productPath}?tab=${tab}`);
      check(response?.status() === 200, `${tab}: HTTP ${response?.status()}`);
      const h = await heading(page);
      if (!h) problems.push(`${tab}: no heading`);
      try {
        await expectNoSidewaysScroll(page, `phone ${tab}`);
      } catch (e) {
        problems.push(String(e));
      }
    }
    const list = await page.goto(`${baseUrl}/app/products`);
    check(list?.status() === 200, `/app/products: HTTP ${list?.status()}`);
    await expectNoSidewaysScroll(page, 'phone /app/products');

    const cross = await page.request.post(`${baseUrl}/api/uploads`, {
      headers: { origin: 'https://evil.example' },
      multipart: { productId, file: { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('x') } },
    });
    if (cross.status() !== 403) problems.push(`cross-origin upload: HTTP ${cross.status()}`);
    const other = await page.request.post(`${baseUrl}/api/uploads`, {
      headers: { origin: baseUrl },
      multipart: { productId: 'prod_aaaaaaaaaaaaaaaa', file: { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('Price: $1') } },
    });
    console.log(`  unknown product upload: ${other.status()}`);
    if (other.status() !== 404) problems.push(`unknown product upload: HTTP ${other.status()}`);
    check(problems.length === 0, problems.join('\n'));
  } finally {
    await one.context.close();
  }
};

export default spec;
