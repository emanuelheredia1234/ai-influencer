/**
 * Review: an unknown console address must answer HTTP 404.
 *
 * `/app/[...missing]` calls `notFound()`, and the console's not-found page is shown, but the
 * response status is 200: the console's `loading.tsx` makes Next stream the page, so the status
 * line has already gone out as 200 before `notFound()` runs. Monitoring, link checkers and
 * scripts see a broken console link as a working page.
 *
 * Run alone: `npm run test:e2e -- review-console`. It needs an account on the fresh database;
 * when `shell.e2e.ts` runs in the same run, it must be the one that creates the first account,
 * so this spec then skips instead of taking registration away from it.
 */
import type { E2ESpec } from './types';
import { DESKTOP, check, openSession } from './helpers';

const account = { name: 'Rae Viewer', email: 'rae.review@example.test', password: 'review passphrase long', workspace: 'Review Co' };

function shellSpecRunsToo(): boolean {
  const filters = process.argv.slice(2);
  return filters.length === 0 || filters.some((filter) => 'shell.e2e.ts'.includes(filter));
}

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const { context, page } = await openSession(browser, DESKTOP, { label: 'review 404' });
  try {
    await page.goto(`${baseUrl}/register`);
    const registrationOpen = (await page.locator('input[name="workspaceName"]').count()) > 0;
    if (registrationOpen) {
      if (shellSpecRunsToo()) {
        console.log('  (review-console-not-found-status: skipped; run it alone so shell.e2e.ts keeps the first account)');
        return;
      }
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
    await page.waitForURL((url) => url.pathname === '/app');

    for (const address of ['/app/this-page-does-not-exist', '/app/products/abc/not-a-tab']) {
      const response = await page.goto(`${baseUrl}${address}`);
      const shown = (await page.locator('main h1').first().innerText()).trim();
      check(shown === 'Nothing here', `${address}: expected the console's not-found page, saw "${shown}".`);
      check(response?.status() === 404, `${address}: the not-found page was answered with HTTP ${response?.status()}, not 404.`);
    }
  } finally {
    await context.close();
  }
};

export default spec;
