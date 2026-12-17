/**
 * The landing page's sample figures (src/app/(marketing)/_parts/figures.ts) cannot drift from the
 * built-in demo: every input figure must equal a constant of src/server/demo/constants.ts, every
 * computed one must be a value that tests/release/demo-numbers.test.ts asserts on the seeded demo
 * (whose last block compares the seeded figures with this file directly), and every figure the
 * page prints must sit inside a block that carries the "Sample data · simulated" tag.
 * No database is involved.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { load, type CheerioAPI } from 'cheerio';
import { describe, expect, it } from 'vitest';
import { COMPARISON_FIGURES, PILOT_FIGURES, QUEUE_ITEMS, SAMPLE_TAG } from '@/app/(marketing)/_parts/figures';
import { Landing } from '@/app/(marketing)/_parts/landing';
import { STORYBOARD } from '@/app/(marketing)/_parts/video';
import { formatMoney } from '@/lib/money';
import { COMPARISON, COMPARISON_PERIOD, PILOT, PILOT_PERIOD } from '@/server/demo/constants';
import { html } from './render';

const p = PILOT_FIGURES;
const c = COMPARISON_FIGURES;
const root = path.resolve(import.meta.dirname, '../..');
const releaseTest = readFileSync(path.join(root, 'tests/release/demo-numbers.test.ts'), 'utf8');

const usd = (minor: number) => formatMoney(minor, 'USD');
const whole = (minor: number) => usd(minor).replace(/\.00$/, '');
const count = (n: number) => n.toLocaleString('en-US');
/** "$41.10" → 4110 */
const minorOf = (figure: string) => Math.round(Number(figure.replace(/[^0-9.]/g, '')) * 100) * (figure.startsWith('−') ? -1 : 1);
const monthOf = (period: string) => new Date(`${period}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

describe('landing figures: inputs equal the demo constants', () => {
  it('Monday Map pilot', () => {
    expect(p.period).toBe(monthOf(PILOT_PERIOD));
    expect(p.price).toBe(whole(PILOT.priceMinor));
    expect(p.orderAmount).toBe(usd(PILOT.priceMinor));
    expect(p.checkoutPreviewPrice).toBe(whole(PILOT.checkoutPreviewPriceMinor));
    expect(p.budget.cap).toBe(whole(PILOT.capMinor));
    expect(p.budget.sharedTools).toBe(whole(PILOT.fixedMinor));
    expect(p.clipCost).toBe(usd(PILOT.clipCostMinor));
    // Two approaches, each with its clips.
    expect(Number(p.clips)).toBe(PILOT.clipsPerApproach * 2);
    expect(p.budget.clipsSpend).toBe(whole(PILOT.clipCostMinor * Number(p.clips)));
    expect(p.unlinkedOrders).toBe(String(PILOT.unlinkedOrders));
    for (const [figures, constants] of [
      [p.tour, PILOT.tour],
      [p.worked, PILOT.worked],
    ] as const) {
      expect(figures.views).toBe(count(constants.views));
      expect(figures.clicks).toBe(count(constants.clicks));
      expect(figures.sessions).toBe(count(constants.sessions));
      expect(figures.starts).toBe(count(constants.starts));
      expect(figures.paid).toBe(count(constants.paid));
      expect(figures.refunds).toBe(count(constants.refunds));
    }
  });

  it('presenter comparison', () => {
    expect(c.period).toBe(monthOf(COMPARISON_PERIOD));
    expect(c.presenters.map((row) => row.name).sort()).toEqual(COMPARISON.presenters.map((row) => row.name).sort());
    for (const row of c.presenters) {
      const constants = COMPARISON.presenters.find((presenter) => presenter.name === row.name)!;
      expect(row.views).toBe(count(constants.views));
      expect(row.clicks).toBe(count(constants.clicks));
      expect(row.orders).toBe(count(constants.orders));
      expect(row.production).toBe(usd(constants.mediaCostMinor));
    }
  });
});

describe('landing figures: computed figures are the ones the release test asserts', () => {
  const asserts = (snippet: string) => expect(releaseTest, snippet).toContain(snippet);

  it('dashboard, approaches, conversion and unlinked orders', () => {
    asserts(`expect(usd(c.contributionMinor)).toBe('${p.afterListedCosts}')`);
    asserts(`expect(c.paidOrders).toBe(${p.paidOrders})`);
    asserts(`expect(c.fullRefunds).toBe(${p.fullRefunds})`);
    asserts(`detail: '${p.linkedOf}'`);
    asserts(`.toFixed(1)).toBe('${p.linkedShare.replace('%', '')}')`);
    asserts(`contributionMinor: ${minorOf(p.tour.earned)}, orders: ${p.tour.paid} }`);
    asserts(`contributionMinor: ${minorOf(p.worked.earned)}, orders: ${p.worked.paid} }`);
    asserts(`toBe('${p.tour.earned}')`);
    asserts(`toBe('${p.worked.earned}')`);
    asserts(`unlinked: ${minorOf(p.unlinkedAmount)}`);
    asserts(`expect(c.excludes.unlinkedOrders).toBe(${p.unlinkedOrders})`);
    asserts(`product_tour: ${Number(p.tour.conversion.replace('%', '')) / 100}, worked_example: ${Number(p.worked.conversion.replace('%', '')) / 100}`);
  });

  it('funnel per video', () => {
    for (const video of [p.tour, p.worked]) {
      const n = (figure: string) => Number(figure.replace(/,/g, ''));
      asserts(
        `code: '${video.code}', views: ${n(video.views)}, clicks: ${n(video.clicks)}, sessions: ${n(video.sessions)}, visitors:`,
      );
      asserts(`starts: ${n(video.starts)}, paid: ${n(video.paid)}, refunds: ${n(video.refunds)} }`);
    }
  });

  it('ledger, budget and the owner console', () => {
    asserts(`sale: ${minorOf(p.ledger.sales)},`);
    asserts(`refund: ${minorOf(p.ledger.refund)},`);
    asserts(`processing_fee: ${minorOf(p.ledger.fees)},`);
    asserts(`production: ${minorOf(p.ledger.production)},`);
    asserts(`shared_tools: ${minorOf(p.ledger.sharedTools)},`);
    asserts(`expect(usd(ledger.afterListedCostsMinor)).toBe('${p.afterListedCosts}')`);
    asserts(`settledClips: ${p.clips} }`);
    asserts(`committedMinor === ${minorOf(p.clipCost)}`);
    asserts(`.toEqual(['${p.budget.cap}.00', '${p.budget.sharedTools}.00', '${p.budget.clipsSpend}.00', '${p.budget.uncommitted}.00'])`);
    const [linked, paid] = p.queue.linked.split(' / ');
    asserts(`linkedOrders: ${linked}, paidOrders: ${paid}, offersOnHold: ${p.queue.offersOnHold} }`);
    asserts(`amountMinor: ${minorOf(p.queue.unusedBudget)}, currency: 'USD'`);
    for (const item of QUEUE_ITEMS) asserts(`['${item.chip}', '${item.title}', '${item.body}', '${item.action}']`);
  });

  it('presenter comparison', () => {
    for (const row of c.presenters) {
      asserts(`expect(figures('${row.name}')).toEqual([${[row.views, row.clicks, row.orders].map((v) => v.replace(/,/g, '')).join(', ')}, ${minorOf(row.production)}, ${minorOf(row.left)}])`);
    }
    asserts(`feesMinor: r.orders! * ${minorOf(c.feePerOrder)}`);
    asserts(`gapMinor: ${minorOf(c.gap)}, narrow: true`);
    asserts(`expect(cmp.caveats[0]).toBe('Contribution excludes fixed costs and labor.')`);
  });
});

describe('landing figures: the words the page quotes from the product are the product’s own', () => {
  const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

  it('storyboard lines, presenters, quality checks, consent notice and AI flags', () => {
    const simulators = source('src/server/creative/simulators.ts');
    for (const scene of STORYBOARD.slice(0, 3)) expect(simulators).toContain(`line: '${scene.line}'`);
    // The presenter cards say what the render shows (captions over still images, a silent track), not the templates' briefs.
    const types = source('src/server/creative/types.ts');
    expect(types).toContain("FICTIONAL_BADGE = 'FICTIONAL AI HOST'");
    expect(source('src/server/media/video/ffmpeg.ts')).toContain('anullsrc');
    const quality = source('src/server/creative/quality.ts');
    for (const label of [
      'Disclosure label on the first frame',
      'Vertical 1080×1920 video',
      'Caption timing inside the video',
      'Tracked destination link reachable',
      'Play it muted: the captions carry the whole message',
      'Open the destination on a phone: link, price and checkout',
    ]) {
      expect(quality).toContain(`'${label}'`);
    }
    expect(source('src/app/(public)/p/[slug]/runtime.tsx')).toContain(
      "'This page counts visits anonymously so the seller can see which videos help. No ads, pixels or recordings. Checkout works either way.'",
    );
    const form = source('src/server/providers/publishing/form.ts');
    for (const flag of ["add('is_ai_generated'", "add('is_aigc'", "add('containsSyntheticMedia'"]) expect(form).toContain(flag);
  });

  it('the realistic presenter: the owner’s own keys, one face from the approved keyframes, no real likeness, a simulator without keys', () => {
    // "With your own Higgsfield or xAI API key": workspace keys, never another workspace's.
    const credentials = source('src/server/providers/credentials.ts');
    expect(credentials).toContain("xai: { env: 'XAI_API_KEY'");
    expect(credentials).toContain("higgsfield: { env: 'HIGGSFIELD_API_KEY'");
    // "The same face in every video": every clip starts from the approved keyframe of its framing.
    expect(source('src/server/creative/presenter-video.ts')).toContain('const keyframe = look.keyframes[d.framing]!;');
    // "Never a real person's likeness".
    expect(source('src/server/creative/presenter-video.ts')).toContain("'real_likeness_not_supported'");
    // "A plainly simulated look lets you try the steps": offered only while no key is set.
    expect(source('src/server/providers/presenter-video/index.ts')).toContain("'Not offered while a Higgsfield or xAI key is set.'");
    // "Its shots open and close a video": hook and call to action only.
    expect(source('src/server/creative/presenter-look.ts')).toContain("if (index === 0) return 'hook';");
  });
});

/** Money, a number with thousands separators, a percentage or "16 / 18". */
const FIGURE = /\$\d{1,3}(?:,\d{3})*(?:\.\d+)?|\b\d{1,3}(?:,\d{3})+\b|\b\d+(?:\.\d+)?%|\b\d+ \/ \d+\b/g;

/** Every non-empty text node of the page, with its text. */
function textNodes($: CheerioAPI) {
  return $('body *')
    .contents()
    .toArray()
    .flatMap((node) => (node.type === 'text' && node.data.trim() !== '' ? [{ node, value: node.data }] : []));
}

describe.each([true, false])('landing figures carry their label (samples: %s)', (samples) => {
  const $ = load(html(<Landing signupOpen samples={samples} samplePages={samples} />));

  it('every block of sample figures has exactly one "Sample data · simulated" tag', () => {
    const scopes = $('[data-sample-scope]').toArray();
    expect(scopes.length).toBeGreaterThanOrEqual(11);
    for (const scope of scopes) {
      const tags = $(scope).find('[data-sample-tag]');
      expect(tags.length, $(scope).text().slice(0, 80)).toBe(1);
      expect(tags.text()).toBe(SAMPLE_TAG);
    }
  });

  it('prints every figure of figures.ts, each inside a labeled block (the sample prices included)', () => {
    const outside: string[] = [];
    for (const { node, value } of textNodes($)) {
      for (const match of value.replace(/\u00a0/g, ' ').matchAll(FIGURE)) {
        const inScope = node.parentNode !== null && $(node.parentNode).closest('[data-sample-scope]').length > 0;
        if (!inScope) outside.push(`${match[0]} in “${value.trim().slice(0, 60)}”`);
      }
    }
    expect(outside).toEqual([]);
    // Short phrases such as "16 of 18" are kept on one line with non-breaking spaces.
    const page = $('body').text().replace(/\u00a0/g, ' ');
    const all = [
      p.afterListedCosts,
      p.linkedShare,
      p.linkedOf,
      ...Object.values(p.ledger),
      p.clipCost,
      ...Object.values(p.tour),
      ...Object.values(p.worked),
      p.unlinkedAmount,
      ...Object.values(p.budget),
      ...Object.values(p.queue),
      c.feePerOrder,
      c.gap,
      ...c.presenters.flatMap((row) => [row.views, row.clicks, row.orders, row.production, row.left]),
    ];
    for (const figure of all) expect(page, figure).toContain(figure);
  });
});
