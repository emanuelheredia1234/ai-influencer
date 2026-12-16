/**
 * The owner's main journey on a phone (360 × 740), in a fresh (non-demo) workspace where every
 * provider is a simulator:
 *
 * register → upload the sample planner PDF → decide every claim → permit the sample page and
 * choose the file buyers receive → approve the $12 offer → approve this month's budget → add
 * and approve a presenter → build the campaign preview → approve the script → render
 * (simulated) → quality review → publish a landing page → tracked link → approve the render →
 * connect a simulated Upload-Post account and pass its private access test → prepare, approve
 * and release a post → a visitor opens /go/<slug> and reaches the landing page (the mock
 * checkout refuses strangers) → the owner, signed in, buys through the same link → download
 * the PDF → the order is on Orders with its source, and Revenue says why a test payment is not
 * counted.
 *
 * Every page visited is checked for sideways scrolling, and the browser must report no errors.
 * Run alone: `npm run test:e2e -- owner-journey`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { buildSamplePlannerPdf } from '../../src/server/media/sample-pdf';
import { PHONE, check, expectNoSidewaysScroll, expectPath, heading, openSession, pageLoaded } from './helpers';
import type { E2ESpec } from './types';

/** The journey waits on background jobs (reading, render, publishing): more than the default spec time. */
export const timeoutSeconds = 900;

const owner = { name: 'Olive Owner', email: 'olive@example.test', password: 'owner journey passphrase', workspace: 'Olive Prints' };

/** Go to an address of the app and check it does not scroll sideways. */
async function visit(page: Page, baseUrl: string, address: string): Promise<void> {
  const response = await page.goto(`${baseUrl}${address}`);
  check(response !== null && response.status() < 400, `${address} answered HTTP ${response?.status()}.`);
  await pageLoaded(page);
  await expectNoSidewaysScroll(page, `phone ${address}`);
}

/** Reload `address` until `ready` holds (background jobs), then check the page width. */
async function waitOn(page: Page, baseUrl: string, address: string, ready: (text: string) => boolean | Promise<boolean>, what: string, seconds = 180): Promise<string> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    await visit(page, baseUrl, address);
    const text = await page.locator('main').first().innerText();
    if (await ready(text)) return text;
    check(Date.now() < deadline, `${what} did not happen within ${seconds} s. The page says:\n${text.slice(0, 1500)}`);
    await page.waitForTimeout(2_500);
  }
}

/** Press a button that asks for confirmation, then confirm in the dialog. */
async function confirmed(page: Page, button: Locator): Promise<void> {
  await button.click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible' });
  await expectNoSidewaysScroll(page, `phone confirmation dialog on ${new URL(page.url()).pathname}`);
  await dialog.locator('[data-confirm]').click();
  await dialog.waitFor({ state: 'hidden' });
}

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const errors: string[] = [];
  const phone = await openSession(browser, PHONE, { label: 'owner' });
  const { page } = phone;
  // Waits below include background jobs on a cold development server.
  phone.context.setDefaultTimeout(90_000);
  try {
    /* ── 1. Register the first account of a fresh database ── */
    await visit(page, baseUrl, '/register');
    check((await heading(page)) === 'Create the first account', 'The fresh database does not offer the first account.');
    await page.getByLabel('Your name').fill(owner.name);
    await page.getByLabel('Email').fill(owner.email);
    await page.getByLabel('Password').fill(owner.password);
    await page.getByLabel('Workspace name').fill(owner.workspace);
    await page.getByRole('button', { name: 'Create account and workspace' }).click();
    await expectPath(page, '/app');
    await expectNoSidewaysScroll(page, 'phone /app');
    check((await page.locator('[data-sample-banner]').count()) === 0, 'A fresh workspace is labeled as sample data.');

    /* ── 2. Upload the sample planner PDF ── */
    await visit(page, baseUrl, '/app/products/new');
    await page.getByLabel('Product name').fill('Monday Map');
    await page.locator('input[name="file"]').setInputFiles({ name: 'Monday Map.pdf', mimeType: 'application/pdf', buffer: await buildSamplePlannerPdf() });
    await page.getByRole('button', { name: 'Add product' }).click();
    await page.waitForURL((url) => /^\/app\/products\/prod_[a-z2-7]{16}$/.test(url.pathname));
    const product = new URL(page.url()).pathname;
    await expectNoSidewaysScroll(page, `phone ${product}`);

    /* ── 3. Evidence: decide every proposed claim ── */
    await waitOn(page, baseUrl, `${product}?tab=claims`, (t) => t.includes('Save five hours every week.') && t.includes('I use this every Sunday.'), 'Reading the PDF into claims');
    const decisions: [string, string][] = [
      ['A six-page printable planner.', 'Approve'],
      ['Plan meals and errands together.', 'Approve'],
      ['Save five hours every week.', 'Reject'],
      ['I use this every Sunday.', 'Approve'],
    ];
    for (const [statement, action] of decisions) {
      const form = page.getByRole('form', { name: `Decide on: ${statement}` });
      await form.getByRole('button', { name: action, exact: true }).click();
      await form.waitFor({ state: 'detached' });
    }
    const claims = await waitOn(page, baseUrl, `${product}?tab=claims`, (t) => (t.match(/APPROVED|Approved/g) ?? []).length >= 3, 'Saving the claim decisions', 30);
    check(/Rejected|REJECTED/.test(claims), 'The outcome promise was not rejected.');
    check((await page.getByRole('button', { name: 'Approve', exact: true }).count()) === 0, 'A claim is still undecided.');

    /* ── 4. Rights: page 4 may be shown; the PDF is the file buyers receive ── */
    await visit(page, baseUrl, `${product}?tab=rights`);
    const permit = page.locator('form', { has: page.getByRole('button', { name: 'Permit pages' }) });
    await permit.getByLabel('Page 4', { exact: true }).check();
    await permit.getByLabel('Who holds the right').fill(owner.workspace);
    await permit.getByLabel('How it was obtained').fill('We made the planner');
    await permit.getByLabel('Allowed use').fill('Public sample in videos and on the landing page');
    await permit.getByRole('button', { name: 'Permit pages' }).click();
    await waitOn(page, baseUrl, `${product}?tab=rights`, (t) => t.includes('Monday Map.pdf, page 4'), 'Rendering the permitted sample page', 60);

    await visit(page, baseUrl, `${product}?tab=sources`);
    await page.getByRole('button', { name: 'Use this file' }).click();
    await page.locator('[data-deliverable]', { hasText: 'Buyers download "Monday Map.pdf"' }).waitFor();

    /* ── 5. The offer: $12 from page 1 of the PDF, approved ── */
    await visit(page, baseUrl, `${product}?tab=offer`);
    const offer = await page.locator('main').innerText();
    check(offer.includes('$12.00') && offer.includes('page 1'), 'The offer does not show the $12 price with its page.');
    await confirmed(page, page.getByRole('button', { name: 'Approve offer' }));
    await waitOn(page, baseUrl, `${product}?tab=offer`, (t) => /Offer version 1\s+APPROVED/i.test(t), 'Approving the offer', 30);

    /* ── 6. This month's budget, then the presenter ── */
    await visit(page, baseUrl, '/app/budget');
    const budget = page.locator('form', { has: page.getByRole('button', { name: /^Approve [A-Z][a-z]+ \d{4}$/ }) }).first();
    await budget.getByLabel('Monthly limit').fill('99');
    await budget.getByLabel('Fixed tools').fill('0');
    await budget.getByRole('button', { name: /^Approve / }).click();
    await waitOn(page, baseUrl, '/app/budget', (t) => t.includes('$99.00'), 'Approving the budget', 30);

    await visit(page, baseUrl, '/app/presenters');
    await page.getByLabel('Template').selectOption({ index: 0 });
    await page.getByRole('button', { name: 'Add presenter' }).click();
    await page.getByRole('button', { name: 'Approve character' }).waitFor();
    await confirmed(page, page.getByRole('button', { name: 'Approve character' }));
    await waitOn(page, baseUrl, '/app/presenters', (t) => t.includes('Nora / Character revision 01') && !t.includes('Approve character'), 'Approving the character', 30);

    /* ── 7. Campaign preview ── */
    await visit(page, baseUrl, '/app/campaigns/new');
    await page.getByLabel('Product', { exact: true }).selectOption({ label: 'Monday Map' });
    await page.getByRole('button', { name: 'Use this product' }).click();
    await page.getByLabel('Presenter').waitFor();
    await expectNoSidewaysScroll(page, 'phone /app/campaigns/new (product chosen)');
    const presenterOption = (await page.getByLabel('Presenter').locator('option').allInnerTexts()).find((o) => o.includes('(approved)'));
    check(presenterOption, 'The approved presenter is not offered for the campaign.');
    await page.getByLabel('Presenter').selectOption({ label: presenterOption });
    await page.getByRole('button', { name: 'Build campaign preview' }).click();
    await page.waitForURL((url) => /^\/app\/preview\/prun_/.test(url.pathname));
    const preview = new URL(page.url()).pathname;
    await waitOn(page, baseUrl, preview, async () => (await page.getByRole('link', { name: /^Open campaign/ }).count()) > 0, 'The campaign preview');
    const campaign = (await page.getByRole('link', { name: /^Open campaign/ }).first().getAttribute('href'))!;
    check(/^\/app\/campaigns\/cmp_/.test(campaign), `Unexpected campaign link ${campaign}.`);

    /* ── 8. Script draft → approve → render ── */
    await visit(page, baseUrl, `${campaign}?tab=scripts`);
    const tour = page.getByRole('link', { name: /A01/ }).first();
    const scripts = (await tour.getAttribute('href'))!;
    const creative = new URL(scripts, baseUrl).searchParams.get('creative')!;
    await waitOn(page, baseUrl, scripts, (t) => t.includes('Ad for Monday Map • AI presenter'), 'Showing the script draft with its disclosure', 60);
    await page.getByRole('button', { name: 'Approve script' }).click();
    await page.getByRole('button', { name: 'Render video' }).waitFor();
    await confirmed(page, page.getByRole('button', { name: 'Render video' }));
    const renders = `${campaign}?tab=renders&creative=${creative}`;
    await waitOn(page, baseUrl, renders, (t) => /Latest render of A01\s+SUCCEEDED/i.test(t) && t.includes('Quality review'), 'The simulated render and its automatic checks', 240);

    /* ── 9. Quality review: the people's checks ── */
    // One check at a time, each saved before the next: a select still on "To check" after a
    // reload is a check that was not saved yet.
    for (let round = 0; ; round++) {
      await visit(page, baseUrl, renders);
      const selects = page.locator('select[name="status"]');
      const values = await selects.evaluateAll((list) => list.map((el) => (el as HTMLSelectElement).value));
      const next = values.indexOf('pending');
      if (next < 0) break;
      check(round < 30, 'The quality checks could not all be saved.');
      const select = selects.nth(next);
      const options = await select.locator('option').allInnerTexts();
      await select.selectOption({ label: options.includes('Pass') ? 'Pass' : options[1]! });
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === new URL(renders, baseUrl).pathname),
        select.locator('xpath=ancestor::form').getByRole('button', { name: 'Save' }).click(),
      ]);
    }
    const blocked = await waitOn(page, baseUrl, renders, (t) => !t.includes('TO CHECK'), 'Saving the quality checks', 30);
    check(blocked.includes('There is no active tracked link for this creative'), `The quality review does not ask for a tracked link:\n${blocked.slice(0, 1500)}`);

    /* ── 10. Landing page: create, approve, publish ── */
    await visit(page, baseUrl, '/app/pages');
    await page.getByLabel('Offer').selectOption({ index: 1 });
    await page.getByLabel('Headline').fill('Plan the whole week on one page');
    await page.getByLabel('What is inside (optional)').fill('A six-page printable planner.\nPlan meals and errands together.');
    await page.getByLabel('Delivery note (optional)').fill('Instant PDF download.');
    await page.getByRole('button', { name: 'Create draft page' }).click();
    await page.waitForURL((url) => /^\/app\/pages\/lp_/.test(url.pathname));
    const landing = new URL(page.url()).pathname;
    await expectNoSidewaysScroll(page, `phone ${landing}`);
    await confirmed(page, page.getByRole('button', { name: 'Approve', exact: true }));
    await page.getByRole('button', { name: 'Publish', exact: true }).waitFor();
    await confirmed(page, page.getByRole('button', { name: 'Publish', exact: true }));
    await waitOn(page, baseUrl, landing, (t) => /\/p\/monday-map\s+PUBLISHED/i.test(t), 'Publishing the landing page', 30);

    /* ── 11. A tracked link for the video, then the render is approved ── */
    await visit(page, baseUrl, '/app/links');
    await page.getByLabel('Placement code').fill('P1');
    await page.getByLabel('Campaign (optional)').selectOption({ index: 1 });
    await page.getByLabel('Creative (optional)').selectOption({ label: 'A01 · Product tour A01' });
    await page.getByLabel('Channel (optional)').selectOption({ label: 'TikTok' });
    await page.getByLabel('Landing page (optional)').selectOption({ label: '/p/monday-map' });
    await page.getByRole('button', { name: 'Create link' }).click();
    await page.getByText(/Link L1 is ready/).waitFor();
    await expectNoSidewaysScroll(page, 'phone /app/links (new link)');

    await visit(page, baseUrl, renders);
    await page.getByRole('button', { name: 'Run automatic checks again' }).click();
    await waitOn(page, baseUrl, renders, (t) => /Quality review\s+PASSED/i.test(t), 'The quality review', 60);
    await confirmed(page, page.getByRole('button', { name: 'Approve render' }));
    await waitOn(page, baseUrl, renders, async () => (await page.getByRole('button', { name: 'Approve render' }).count()) === 0, 'Approving the render', 30);

    /* ── 12. A simulated Upload-Post account and its private access test ── */
    await visit(page, baseUrl, '/app/publish/accounts');
    check((await page.locator('main').innerText()).includes('SIMULATOR'), 'Publishing is not simulated in a workspace without a key.');
    await page.getByLabel('New profile name').fill('oliveprints');
    await page.getByRole('button', { name: 'Create profile' }).click();
    await waitOn(page, baseUrl, '/app/publish/accounts', (t) => t.includes('YouTube Shorts @oliveprints_youtube'), 'Connecting the simulated accounts', 60);
    const youtube = page.getByRole('row', { name: /YouTube Shorts @oliveprints_youtube/ });
    await youtube.getByRole('button', { name: 'Run private test' }).click();
    await waitOn(
      page,
      baseUrl,
      '/app/publish/accounts',
      (t) => /YouTube Shorts @oliveprints_youtube\s+oliveprints\s+CONNECTED\s+ON\b/.test(t),
      'The private access test on YouTube Shorts',
      240,
    );

    /* ── 13. Prepare, approve and release a post ── */
    await visit(page, baseUrl, '/app/publish');
    await page.getByLabel('Video').selectOption({ label: 'C1 A01 · Product tour A01' });
    await page.getByLabel('Channel').selectOption({ label: 'YouTube Shorts' });
    await page.getByLabel('Account (optional)').selectOption({ label: 'YouTube Shorts · @oliveprints_youtube' });
    await page.getByLabel('Release').selectOption({ label: 'Direct: post through Upload-Post' });
    await page.getByLabel('Placement code').fill('P2');
    await page.getByLabel('Title').fill('Monday Map: plan the week on one page');
    await page.getByRole('button', { name: 'Prepare and ask for approval' }).click();
    await page.waitForURL((url) => /^\/app\/publish\/pub_/.test(url.pathname));
    const publication = new URL(page.url()).pathname;
    await expectNoSidewaysScroll(page, `phone ${publication}`);
    const slug = /\/go\/([a-z0-9-]+)/.exec(await page.locator('main').innerText())?.[1];
    check(slug, 'The publication has no tracked link.');
    await confirmed(page, page.getByRole('button', { name: 'Approve', exact: true }));
    await page.getByRole('button', { name: 'Release', exact: true }).waitFor();
    await confirmed(page, page.getByRole('button', { name: 'Release', exact: true }));
    await waitOn(page, baseUrl, publication, (t) => /on YouTube Shorts\s+PUBLISHED/i.test(t), 'Publishing the post', 300);
    await visit(page, baseUrl, '/app/publish');

    /* ── 14. A visitor follows the link; the mock checkout refuses strangers ── */
    const visitor = await openSession(browser, PHONE, { label: 'visitor' });
    try {
      const v = visitor.page;
      await v.goto(`${baseUrl}/go/${slug}`);
      await expectPath(v, '/p/monday-map');
      await v.waitForURL((url) => !url.searchParams.has('c'));
      await expectNoSidewaysScroll(v, 'phone /p/monday-map (visitor)');
      const pageText = await v.locator('main').innerText();
      check(pageText.includes('Plan the whole week on one page') && pageText.includes('$12.00'), 'The landing page does not show the headline and the $12 price.');
      await v.getByRole('button', { name: 'Get it now' }).click();
      await v.waitForURL((url) => url.pathname.startsWith('/checkout/mock/'));
      await expectNoSidewaysScroll(v, 'phone mock checkout (visitor)');
      check((await v.getByRole('button', { name: /^Pay/ }).count()) === 0, 'A stranger can pay in the mock checkout of a real workspace.');
      check((await v.locator('main').innerText()).includes('not taking payments yet'), 'The mock checkout does not tell a stranger why it cannot pay.');
      errors.push(...visitor.errors);
    } finally {
      await visitor.context.close();
    }

    /* ── 15. The owner, signed in, buys through the same link and downloads the file ── */
    await page.goto(`${baseUrl}/go/${slug}`);
    await expectPath(page, '/p/monday-map');
    // The page's runtime has opened the visit once it takes the click id out of the address.
    await page.waitForURL((url) => !url.searchParams.has('c'));
    await expectNoSidewaysScroll(page, 'phone /p/monday-map (owner)');
    await page.getByRole('button', { name: 'Get it now' }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/checkout/mock/'));
    await expectNoSidewaysScroll(page, 'phone mock checkout (owner)');
    const orderNumber = /ORDER (MM-\d{3})/i.exec(await page.locator('main').innerText())?.[1]?.toUpperCase();
    check(orderNumber, 'The mock checkout shows no order number.');
    await page.getByRole('button', { name: /^Pay/ }).click();
    await page.waitForURL((url) => url.pathname.startsWith('/order/'));
    await page.getByRole('button', { name: 'Download' }).waitFor({ state: 'visible' });
    await expectNoSidewaysScroll(page, 'phone order page');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download' }).click()]);
    check(path.extname(download.suggestedFilename()).toLowerCase() === '.pdf', `The download is "${download.suggestedFilename()}", not a PDF.`);
    const file = await download.path();
    check(file !== null && readFileSync(file).subarray(0, 5).toString('latin1') === '%PDF-', 'The downloaded file is not the planner PDF.');

    /* ── 16. The order on Orders with its source; Revenue explains the test payment ── */
    const orders = await waitOn(page, baseUrl, '/app/orders', (t) => t.includes(orderNumber), 'The order on Orders', 30);
    const row = orders.split('\n').slice(orders.split('\n').findIndex((line) => line.trim() === orderNumber)).slice(0, 12).join('\n');
    check(/PAID/i.test(row), `Order ${orderNumber} is not paid on Orders:\n${row}`);
    check(/Link L\d+/.test(row), `Order ${orderNumber} has no tracked source on Orders:\n${row}`);
    await page.getByRole('link', { name: orderNumber }).first().click();
    await page.waitForURL((url) => /^\/app\/orders\/ord_/.test(url.pathname));
    await expectNoSidewaysScroll(page, 'phone order detail');

    const revenue = await waitOn(page, baseUrl, '/app/revenue', (t) => t.includes('test payment'), 'The test payment note on Revenue', 30);
    check(revenue.includes('1 test payment not counted'), 'Revenue does not say that the test payment is left out.');
    await page.getByRole('link', { name: 'See orders and their sources' }).click();
    await expectPath(page, '/app/orders');

    errors.push(...phone.errors);
  } finally {
    await phone.context.close();
  }
  check(errors.length === 0, `The browser reported errors:\n${errors.join('\n')}`);
};

export default spec;
