/**
 * The sample workspaces end to end, on a phone (360 px):
 *
 * 1. Register the first account and open "Monday Map (sample)" through the workspace switcher.
 * 2. Revenue shows $132.30 and the SAMPLE DATA strip.
 * 3. The owner queue shows the HELD price mismatch.
 * 4. The Monday Map sample page withholds checkout while the price is being confirmed (E3).
 * 5. A mock checkout end to end on the sample page that is open for sale (the presenter
 *    comparison sample) delivers the download.
 * Every page is checked for sideways scrolling.
 *
 * The demo must be seeded, which the shared harness turns off (SEED_DEMO=false), and this spec
 * must create the first account, so it needs a server of its own. It runs with
 *   E2E_SEED_DEMO=1 npm run test:e2e -- demo
 * once the harness starts the server with SEED_DEMO=true for that switch. In any other run it
 * FAILS at once with the reason (it never reports a pass for checks it did not make, and it
 * touches nothing, so shell.e2e.ts still gets the first account).
 */
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import type { E2ESpec } from './types';
import { PHONE, check, expectNoSidewaysScroll, expectPath, openSession } from './helpers';

const account = { name: 'Demo Visitor', email: 'demo.visitor@example.test', password: 'demo visitor passphrase', workspace: 'Visitor Shop' };

function shellSpecRunsToo(): boolean {
  const filters = process.argv.slice(2);
  return filters.length === 0 || filters.some((filter) => 'shell.e2e.ts'.includes(filter));
}

/** Why this run cannot check the sample, or null when it can. */
function cannotRun(): string | null {
  if (process.env.E2E_SEED_DEMO !== '1') {
    return 'demo.e2e.ts was NOT run: it needs a server started with the sample seeded. Run it alone with E2E_SEED_DEMO=1 npm run test:e2e -- demo (the harness must pass SEED_DEMO=true for that switch).';
  }
  if (shellSpecRunsToo()) {
    return 'demo.e2e.ts was NOT run: it registers the first account, which shell.e2e.ts in the same run needs. Run it alone: E2E_SEED_DEMO=1 npm run test:e2e -- demo';
  }
  return null;
}

async function signInOrRegister(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/register`);
  if ((await page.locator('input[name="workspaceName"]').count()) > 0) {
    await page.getByLabel('Your name').fill(account.name);
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByLabel('Workspace name').fill(account.workspace);
    await page.getByRole('button', { name: /create/i }).click();
  } else {
    await page.goto(`${baseUrl}/login`);
    await page.getByLabel('Email').fill(account.email);
    await page.getByLabel('Password').fill(account.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
  }
  await expectPath(page, '/app');
}

async function mainText(page: Page): Promise<string> {
  await page.locator('main').first().waitFor({ state: 'visible' });
  return page.locator('body').innerText();
}

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const reason = cannotRun();
  if (reason) throw new Error(reason);
  const { context, page, errors } = await openSession(browser, PHONE, { label: 'demo' });
  try {
    /* 1. First account, then the sample workspace through the switcher (in the "More" sheet). */
    await signInOrRegister(page, baseUrl);
    // The server seeds the demo in the background at first start; wait for it to appear.
    const sheet = page.locator('dialog.sheet');
    const target = sheet.getByRole('button', { name: /Monday Map \(sample\)/ });
    for (let attempt = 0; ; attempt++) {
      await page.locator('[data-more-button]').click();
      await sheet.waitFor({ state: 'visible' });
      // The other workspaces are listed inside the switcher's <details>.
      const summary = sheet.locator('details summary').first();
      if ((await summary.count()) > 0) {
        await summary.click();
        if ((await target.count()) > 0) break;
      }
      check(attempt < 60, 'The switcher never listed "Monday Map (sample)": the server was not started with SEED_DEMO=true (does the harness honour E2E_SEED_DEMO=1?).');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(3_000);
      await page.reload();
    }
    await expectNoSidewaysScroll(page, 'phone More sheet');
    await target.click();
    await page.locator('[data-workspace-name]', { hasText: 'Monday Map (sample)' }).first().waitFor({ state: 'attached' });

    /* 2. Revenue: $132.30 with the SAMPLE DATA strip. */
    let revenue = '';
    for (let attempt = 0; attempt < 60; attempt++) {
      await page.goto(`${baseUrl}/app/revenue?period=2026-12`);
      revenue = await mainText(page);
      if (revenue.includes('$132.30')) break;
      await page.waitForTimeout(3_000); // the seed may still be writing the month
    }
    check(revenue.includes('$132.30'), 'Revenue does not show $132.30 for December 2026.');
    check(await page.locator('[data-sample-banner]').first().isVisible(), 'Revenue does not show the SAMPLE DATA strip.');
    check(/sample data/i.test(revenue), 'The SAMPLE DATA label is missing on Revenue.');
    check((await page.locator('[data-role]').first().innerText()).includes('Viewer'), 'The demo is not read-only for this account.');
    await expectNoSidewaysScroll(page, 'phone /app/revenue (sample)');

    /* 3. Owner queue: the HELD price mismatch. */
    await page.goto(`${baseUrl}/app`);
    const queue = await mainText(page);
    check(/HELD/.test(queue) && queue.includes('Price mismatch'), 'The queue does not show the HELD price mismatch.');
    check(queue.includes('The new checkout preview says $15'), 'The price mismatch does not show the old and new price.');
    await expectNoSidewaysScroll(page, 'phone /app (sample)');

    /* 4. The Monday Map page withholds checkout while the price is being confirmed. */
    await page.goto(`${baseUrl}/p/monday-map-sample`);
    const held = await mainText(page);
    check(await page.locator('[data-sample-banner]').first().isVisible(), 'The sample landing page is not labeled as sample data.');
    check(held.includes('Price being confirmed'), 'The Monday Map sample page states a price while the price is in conflict.');
    check((await page.locator('form[action="/api/checkout"]').count()) === 0, 'The Monday Map sample page offers checkout during the price conflict.');
    await expectNoSidewaysScroll(page, 'phone /p/monday-map-sample');

    /* 5. Mock checkout end to end on the sample page that sells, then the download. */
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await page.goto(`${baseUrl}/p/monday-map-comparison-sample`);
      if (response?.status() === 200) break;
      await page.waitForTimeout(3_000); // the second sample workspace is seeded after the first
    }
    check(await page.locator('[data-sample-banner]').first().isVisible(), 'The comparison sample page is not labeled as sample data.');
    check((await mainText(page)).includes('$12'), 'The comparison sample page does not show the $12 price.');
    await expectNoSidewaysScroll(page, 'phone /p/monday-map-comparison-sample');
    await page.locator('form[action="/api/checkout"] button[type="submit"]').first().click();
    await page.waitForURL((url) => url.pathname.startsWith('/checkout/mock/'));
    await expectNoSidewaysScroll(page, 'phone mock checkout');
    await page.getByRole('button', { name: /^Pay/ }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/order/'));
    await page.getByRole('button', { name: 'Download' }).waitFor({ state: 'visible' });
    await expectNoSidewaysScroll(page, 'phone order page');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download' }).click()]);
    check(download.suggestedFilename().toLowerCase().endsWith('.pdf'), `The download is "${download.suggestedFilename()}", not a PDF.`);
    const file = await download.path();
    check(file !== null && readFileSync(file).subarray(0, 5).toString('latin1') === '%PDF-', 'The downloaded file is not the planner PDF.');

    check(errors.length === 0, `Errors in the browser:\n${errors.join('\n')}`);
  } finally {
    await context.close();
  }
};

export default spec;
