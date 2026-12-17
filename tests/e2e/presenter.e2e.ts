/**
 * The realistic AI presenter on a phone (360 × 800), in a fresh workspace with no keys, so the
 * presenter simulator is the only service on offer:
 *
 * register → product (sample planner PDF, claims, sample page, file, offer) and this month's
 * budget → add Nora → the "Realistic look" wizard: describe (the guard's message shows under the
 * field), candidate faces, pick the face, keyframes, voice sample, keep the stills, attest and
 * approve the character → a campaign with that presenter drafts a script with presenter shots →
 * approve and render it (the confirmation quotes the clips) → the clips come in with their cost
 * and stills → the quality review's continuity item shows the approved references beside the
 * clip stills → the reviewer approves the presenter checks; the render itself stays unapprovable
 * because simulated presenter clips are never published, and the page says so.
 *
 * Every page visited is checked for sideways scrolling; the browser must report no errors.
 * Run alone: `npm run test:e2e -- presenter`.
 */
import type { Locator, Page } from 'playwright';
import { buildSamplePlannerPdf } from '../../src/server/media/sample-pdf';
import { check, expectNoSidewaysScroll, expectPath, heading, openSession, pageLoaded } from './helpers';
import type { E2ESpec } from './types';

/** The spec waits on background jobs (reading the PDF, drafting, generating, rendering). */
export const timeoutSeconds = 900;

const PHONE = { width: 360, height: 800 } as const;
const owner = { name: 'Petra Owner', email: 'petra@example.test', password: 'presenter journey passphrase', workspace: 'Petra Prints' };

/** Wait until React has hydrated the page's forms and buttons: typing before that can be lost. */
async function hydrated(page: Page): Promise<void> {
  await page.waitForFunction(
    () => [...document.querySelectorAll('main form, main button')].every((el) => Object.keys(el).some((key) => key.startsWith('__reactFiber'))),
    null,
    { timeout: 60_000 },
  );
}

async function visit(page: Page, baseUrl: string, address: string): Promise<void> {
  const response = await page.goto(`${baseUrl}${address}`);
  check(response !== null && response.status() < 400, `${address} answered HTTP ${response?.status()}.`);
  await pageLoaded(page);
  await hydrated(page);
  await expectNoSidewaysScroll(page, `phone ${address}`);
}

async function waitOn(page: Page, baseUrl: string, address: string, ready: (text: string) => boolean | Promise<boolean>, what: string, seconds = 180): Promise<string> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    await visit(page, baseUrl, address);
    const text = await page.locator('main').first().innerText();
    if (await ready(text)) return text;
    check(Date.now() < deadline, `${what} did not happen within ${seconds} s. The page says:\n${text.slice(0, 2000)}`);
    await page.waitForTimeout(2_500);
  }
}

/** Press a button that asks first, check what the dialog says, confirm, and fail on an error shown in it. */
async function confirmed(page: Page, button: Locator, expect?: RegExp): Promise<string> {
  await button.click();
  const dialog = page.locator('dialog[open]');
  await dialog.waitFor({ state: 'visible' });
  await expectNoSidewaysScroll(page, `phone confirmation dialog on ${new URL(page.url()).pathname}`);
  const said = (await dialog.innerText()).replace(/\s+/g, ' ');
  if (expect) check(expect.test(said), `The confirmation does not say ${expect}: ${said}`);
  await dialog.locator('[data-confirm]').click();
  const outcome = await Promise.race([
    dialog.waitFor({ state: 'hidden' }).then(() => 'closed' as const),
    dialog.locator('[role="alert"]').waitFor({ state: 'visible' }).then(() => 'error' as const),
  ]);
  if (outcome === 'error') throw new Error(`The action was refused: ${(await dialog.locator('[role="alert"]').innerText()).trim()}`);
  return said;
}

/** Fill a field and make sure it holds exactly the text (a re-render mid-typing would lose it). */
async function fillExactly(field: Locator, value: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await field.fill(value);
    if ((await field.inputValue()) === value) return;
  }
  check(false, `The field did not keep "${value}".`);
}

const spec: E2ESpec = async ({ baseUrl, browser }) => {
  const phone = await openSession(browser, PHONE, { label: 'owner' });
  const { page } = phone;
  phone.context.setDefaultTimeout(90_000);
  try {
    /* ── 1. The first account of a fresh database: no keys anywhere ── */
    await visit(page, baseUrl, '/register');
    check((await heading(page)) === 'Create the first account', 'The fresh database does not offer the first account.');
    await page.getByLabel('Your name').fill(owner.name);
    await page.getByLabel('Email').fill(owner.email);
    await page.getByLabel('Password').fill(owner.password);
    await page.getByLabel('Workspace name').fill(owner.workspace);
    await page.getByRole('button', { name: 'Create account and workspace' }).click();
    await expectPath(page, '/app');

    /* ── 2. A product to promote, and this month's budget ── */
    await visit(page, baseUrl, '/app/products/new');
    await page.getByLabel('Product name').fill('Monday Map');
    await page.locator('input[name="file"]').setInputFiles({ name: 'Monday Map.pdf', mimeType: 'application/pdf', buffer: await buildSamplePlannerPdf() });
    await page.getByRole('button', { name: 'Add product' }).click();
    await page.waitForURL((url) => /^\/app\/products\/prod_[a-z2-7]{16}$/.test(url.pathname));
    const product = new URL(page.url()).pathname;
    await waitOn(page, baseUrl, `${product}?tab=claims`, (t) => t.includes('Save five hours every week.') && t.includes('I use this every Sunday.'), 'Reading the PDF into claims');
    for (const [statement, action] of [
      ['A six-page printable planner.', 'Approve'],
      ['Plan meals and errands together.', 'Approve'],
      ['Save five hours every week.', 'Reject'],
      ['I use this every Sunday.', 'Approve'],
    ] as const) {
      const form = page.getByRole('form', { name: `Decide on: ${statement}` });
      await form.getByRole('button', { name: action, exact: true }).click();
      await form.waitFor({ state: 'detached' });
    }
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
    await visit(page, baseUrl, `${product}?tab=offer`);
    await confirmed(page, page.getByRole('button', { name: 'Approve offer' }));
    await waitOn(page, baseUrl, `${product}?tab=offer`, (t) => /Offer version 1\s+APPROVED/i.test(t), 'Approving the offer', 30);

    await visit(page, baseUrl, '/app/budget');
    const budget = page.locator('form', { has: page.getByRole('button', { name: /^Approve [A-Z][a-z]+ \d{4}$/ }) }).first();
    await budget.getByLabel('Monthly limit').fill('99');
    await budget.getByLabel('Fixed tools').fill('0');
    await budget.getByRole('button', { name: /^Approve / }).click();
    await waitOn(page, baseUrl, '/app/budget', (t) => t.includes('$99.00'), 'Approving the budget', 30);

    /* ── 3. Nora, then her realistic look on the simulator ── */
    await visit(page, baseUrl, '/app/presenters');
    await page.getByLabel('Template').selectOption({ index: 0 });
    await page.getByRole('button', { name: 'Add presenter' }).click();
    await page.getByRole('link', { name: 'Realistic look' }).first().waitFor();
    const presenter = (await page.getByRole('link', { name: 'Realistic look' }).first().getAttribute('href'))!;
    check(/^\/app\/presenters\/pres_[a-z2-7]{16}$/.test(presenter), `Unexpected presenter link ${presenter}.`);
    await visit(page, baseUrl, presenter);

    // Without a key the simulator is the only choice; Higgsfield and xAI say how to enable them.
    const describe = page.getByRole('form', { name: 'Describe the realistic look' });
    check(await describe.getByRole('radio', { name: /^Simulator/ }).isChecked(), 'The simulator is not the chosen service in a workspace without keys.');
    check(await describe.getByRole('radio', { name: /^Higgsfield/ }).isDisabled(), 'Higgsfield is offered without a Higgsfield key.');
    check(await describe.getByRole('radio', { name: /^Grok \(xAI\)/ }).isDisabled(), 'xAI is offered without an xAI key.');

    // The guard's message shows under the field, and nothing is generated.
    await fillExactly(describe.getByLabel('Appearance'), 'Adult woman with a dark bob who looks like Taylor Swift');
    await fillExactly(describe.getByLabel('Wardrobe, set and light'), 'Green sweater, bright daylight desk, soft window light');
    await describe.getByRole('button', { name: 'Save and continue' }).click();
    const fieldError = page.locator('[data-field-error="appearance"]');
    await fieldError.waitFor();
    check(/names? or imitates? a real person/.test(await fieldError.innerText()), `The appearance field does not say why it was refused: ${await fieldError.innerText()}`);
    await expectNoSidewaysScroll(page, 'phone wizard with the guard message');

    await fillExactly(describe.getByLabel('Appearance'), 'Adult woman in her thirties, dark bob haircut, green sweater');
    await describe.getByLabel('Voice').selectOption({ value: 'sim-calm' });
    await describe.getByRole('button', { name: 'Save and continue' }).click();
    await page.getByRole('button', { name: 'Make 4 candidate faces' }).waitFor();
    await hydrated(page);
    await expectNoSidewaysScroll(page, 'phone wizard, faces');

    await confirmed(page, page.getByRole('button', { name: 'Make 4 candidate faces' }), /Up to \$0\.20 is reserved/);
    // The page refreshes itself while the faces are made.
    await page.getByRole('radio', { name: 'Candidate face 2' }).waitFor({ timeout: 180_000 });
    await hydrated(page);
    await page.getByRole('radio', { name: 'Candidate face 2' }).check();
    await page.getByRole('button', { name: 'Use this face' }).click();
    await page.getByRole('button', { name: 'Make the side view and keyframes' }).waitFor();
    await hydrated(page);
    await expectNoSidewaysScroll(page, 'phone wizard, keyframes');

    await confirmed(page, page.getByRole('button', { name: 'Make the side view and keyframes' }), /3 stills of the chosen face/);
    await page.getByRole('button', { name: 'Use these stills' }).waitFor({ timeout: 180_000 });
    await visit(page, baseUrl, presenter);
    await confirmed(page, page.getByRole('button', { name: 'Make a voice sample' }), /reserved from this month/);
    await page.locator('audio').first().waitFor();
    await hydrated(page);
    await page.getByRole('button', { name: 'Use these stills' }).click();
    await page.getByRole('button', { name: 'Approve character' }).waitFor();
    await hydrated(page);
    await expectNoSidewaysScroll(page, 'phone wizard, review');

    // The review names the service, says the same face is reused, and shows the settings hash.
    const review = await page.locator('#review').innerText();
    check(review.includes('Made with Simulator. The same face in every video.'), `The review does not name the service:\n${review.slice(0, 800)}`);
    check(/Settings hash\s+[0-9a-f]{64}/i.test(review), 'The review does not show the settings hash.');
    check(review.includes('Provenance'), 'The review does not show where the stills came from.');
    const approve = page.getByRole('form', { name: 'Approve the character' });
    await approve.getByRole('checkbox', { name: /^Generated from a description/ }).check();
    await approve.getByRole('checkbox', { name: /^A preset voice of the provider/ }).check();
    await approve.getByRole('button', { name: 'Approve character' }).click();
    await page.getByRole('button', { name: 'Draft a revision to change the look' }).waitFor();
    await waitOn(page, baseUrl, presenter, (t) => t.includes('A simulated realistic person'), 'Approving the character', 30);

    /* ── 4. A campaign with that presenter drafts presenter shots ── */
    await visit(page, baseUrl, '/app/campaigns/new');
    await page.getByLabel('Product', { exact: true }).selectOption({ label: 'Monday Map' });
    await page.getByRole('button', { name: 'Use this product' }).click();
    await page.getByLabel('Presenter').waitFor();
    await hydrated(page);
    const option = (await page.getByLabel('Presenter').locator('option').allInnerTexts()).find((o) => o.includes('(approved)') && o.includes('realistic look'));
    check(option, 'The approved realistic presenter is not offered for the campaign.');
    await page.getByLabel('Presenter').selectOption({ label: option });
    await page.getByRole('button', { name: 'Build campaign preview' }).click();
    await page.waitForURL((url) => /^\/app\/preview\/prun_/.test(url.pathname));
    const preview = new URL(page.url()).pathname;
    await waitOn(page, baseUrl, preview, async () => (await page.getByRole('link', { name: /^Open campaign/ }).count()) > 0, 'The campaign preview', 240);
    const campaign = (await page.getByRole('link', { name: /^Open campaign/ }).first().getAttribute('href'))!;

    await visit(page, baseUrl, `${campaign}?tab=scripts`);
    const scripts = (await page.getByRole('link', { name: /A01/ }).first().getAttribute('href'))!;
    const creative = new URL(scripts, baseUrl).searchParams.get('creative')!;
    // Chips are set in capitals.
    const script = await waitOn(page, baseUrl, scripts, (t) => /presenter shot/i.test(t), 'Drafting a script with presenter shots', 120);
    check((script.match(/PRESENTER SHOT/g) ?? []).length === 2, 'The draft does not carry two presenter shots (hook and call to action).');

    await page.getByRole('button', { name: 'Approve script' }).click();
    await page.getByRole('button', { name: 'Render video' }).waitFor();
    await hydrated(page);
    await confirmed(page, page.getByRole('button', { name: 'Render video' }), /2 generated presenter shots \(Simulator, simulated: nothing is paid\): 0 reused at no cost, 2 new, reserved first: up to \$0\.\d\d/);

    /* ── 5. The clips, the render and the quality review ── */
    const renders = `${campaign}?tab=renders&creative=${creative}`;
    const done = await waitOn(
      page,
      baseUrl,
      renders,
      (t) => /Latest render of A01\s+SUCCEEDED/i.test(t) && t.includes('Quality review') && !t.includes('The quality check is running'),
      'The presenter clips, the render and its automatic checks',
      400,
    );
    check(/Presenter shots, attempt 1/.test(done), 'The render shows no presenter shots.');
    check((done.match(/Modeled|MODELED/g) ?? []).length >= 2, 'The clips do not say how their cost is known.');
    check(done.includes('Simulated presenter shots'), 'The render does not say its presenter shots are simulated.');
    check((await page.locator('img[alt="Scene 1, still at 50 %"]').count()) === 1, 'The first clip shows no stills.');

    // The continuity item: the approved keyframe beside each clip's stills, then the references.
    const continuity = page.locator('li', { has: page.locator('input[name="key"][value="presenter_continuity"]') });
    await continuity.locator('img[alt="Scene 1: approved keyframe"]').waitFor();
    check((await continuity.locator('img[alt^="Scene 1: clip still"]').count()) === 3, 'The continuity item does not show the stills of scene 1.');
    check((await continuity.locator('img[alt="Front reference"]').count()) === 1, 'The continuity item does not show the front reference.');

    // The reviewer approves the presenter checks, one at a time.
    for (const key of ['presenter_continuity', 'presenter_speech_matches_line']) {
      const form = page.locator('form', { has: page.locator(`input[name="key"][value="${key}"]`) });
      await form.locator('select[name="status"]').selectOption({ label: 'Pass' });
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === new URL(renders, baseUrl).pathname),
        form.getByRole('button', { name: 'Save' }).click(),
      ]);
      await visit(page, baseUrl, renders);
      check((await page.locator('form', { has: page.locator(`input[name="key"][value="${key}"]`) }).locator('select[name="status"]').inputValue()) === 'pass', `${key} was not saved as passed.`);
    }

    // Simulated presenter clips are never published: the render cannot be approved, and the page says why.
    const reviewed = await page.locator('main').innerText();
    check(reviewed.includes('The presenter clips are simulated'), 'The quality review does not explain why the render cannot be approved.');
    check(await page.getByRole('button', { name: 'Approve render' }).isDisabled(), 'A render with simulated presenter clips can be approved.');
    await expectNoSidewaysScroll(page, 'phone renders with the quality review');
  } finally {
    await phone.context.close();
  }
  check(phone.errors.length === 0, `The browser reported errors:\n${phone.errors.join('\n')}`);
};

export default spec;
