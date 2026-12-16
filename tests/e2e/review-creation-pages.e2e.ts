/**
 * Review: /app/ideas and /s/[slug] render on a phone (360 px); the sample page is noindex.
 * Run alone: `npm run test:e2e -- review-creation`.
 */
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, openSession } from './helpers';

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const one = await openSession(browser, PHONE, { label: 'review creation' });
  const problems: string[] = [];
  try {
    const page = one.page;
    await page.goto(`${baseUrl}/register`);
    await page.getByLabel('Your name').fill('Cleo Review');
    await page.getByLabel('Email').fill('cleo.review@example.test');
    await page.getByLabel('Password').fill('review passphrase long');
    await page.getByLabel('Workspace name').fill('Creation Review');
    await page.getByRole('button', { name: /create/i }).click();
    await page.waitForURL((url) => url.pathname === '/app');

    const r = await page.goto(`${baseUrl}/app/ideas`);
    check(r?.status() === 200, `/app/ideas HTTP ${r?.status()}`);
    await expectNoSidewaysScroll(page, 'phone /app/ideas empty');
    await page.getByRole('textbox', { name: /^Requests/ }).fill(
      'How many gallons of paint do I need for a 12 x 14 bedroom?\nHow much paint to buy for walls with two windows?\nmy name is hector ramirez, how do I estimate paint coverage?',
    );
    await page.getByLabel('People gave permission for these requests to be used').check();
    await page.getByRole('button', { name: 'Import and group' }).click();
    await page.getByRole('button', { name: 'Propose a concept' }).first().waitFor({ timeout: 60_000 });
    const body = await page.locator('main').innerText();
    if (/hector/i.test(body)) problems.push('a lower-case name ("hector ramirez") is shown as evidence on /app/ideas after redaction');
    await expectNoSidewaysScroll(page, 'phone /app/ideas themes');
    await page.getByRole('button', { name: 'Propose a concept' }).first().click();
    await page.getByRole('button', { name: 'Build a private sample' }).waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Build a private sample' }).click();
    await page.getByText(/\/s\/[a-z2-7]{32}/).first().waitFor({ timeout: 60_000 });
    await expectNoSidewaysScroll(page, 'phone /app/ideas sample');
    const link = (await page.getByText(/\/s\/[a-z2-7]{32}/).first().innerText()).trim();
    const slug = /\/s\/([a-z2-7]{32})/.exec(link)![1]!;

    const anon = await openSession(browser, PHONE, { label: 'review creation anon' });
    try {
      const s = await anon.page.goto(`${baseUrl}/s/${slug}`);
      check(s?.status() === 200, `/s HTTP ${s?.status()}`);
      const robots = await anon.page.locator('meta[name="robots"]').getAttribute('content');
      if (!robots || !/noindex/.test(robots)) problems.push(`/s robots meta: ${robots}`);
      await expectNoSidewaysScroll(anon.page, 'phone /s/[slug]');
      const bad = await anon.page.goto(`${baseUrl}/s/${'a'.repeat(32)}`);
      if (bad?.status() !== 404) problems.push(`unknown slug HTTP ${bad?.status()}`);
    } finally {
      await anon.context.close();
    }
  } finally {
    await one.context.close();
  }
  if (problems.length) throw new Error(problems.join('\n'));
};

export default spec;
