/**
 * Every figure the landing page shows. All of them are simulated sample data from the built-in
 * Monday Map example, and the page shows each one next to a "Sample data · simulated" tag.
 *
 * Nothing here is computed for the page: each value is a constant of
 * `src/server/demo/constants.ts` or a value that `tests/release/demo-numbers.test.ts` asserts on
 * the seeded demo, as the comment beside it says. Two tests keep them honest:
 * `tests/ui/landing-figures.test.tsx` (no database: constants and the release test's assertions)
 * and the last block of `tests/release/demo-numbers.test.ts` (the seeded demo itself).
 *
 * This module is plain data with no imports, so the landing page stays free of server code.
 */

/** The tag that sits beside every sample figure. */
export const SAMPLE_TAG = 'Sample data · simulated';

/** The Monday Map pilot, December 2026 (sample workspace "Monday Map (sample)"). */
export const PILOT_FIGURES = {
  /** PILOT_PERIOD '2026-12'. */
  period: 'December 2026',
  /** PILOT.priceMinor 1200. */
  price: '$12',
  /** PILOT.priceMinor 1200, as one order's payment. */
  orderAmount: '$12.00',
  /** PILOT.checkoutPreviewPriceMinor 1500 (the Q3 price mismatch). */
  checkoutPreviewPrice: '$15',
  /** demo-numbers "dashboard": contributionMinor; "budget and ledger": afterListedCostsMinor. */
  afterListedCosts: '$132.30',
  /** demo-numbers "dashboard": paidOrders 18. */
  paidOrders: '18',
  /** demo-numbers "dashboard": fullRefunds 1. */
  fullRefunds: '1',
  /** demo-numbers "dashboard": linked share 88.9. */
  linkedShare: '88.9%',
  /** demo-numbers "dashboard": linked.detail '16 of 18'. */
  linkedOf: '16 of 18',
  /** demo-numbers "budget and ledger": ledger lines sale 21600, refund −1200, processing_fee −1170, production −3000, shared_tools −3000. */
  ledger: {
    sales: '$216.00',
    refund: '−$12.00',
    fees: '−$11.70',
    production: '−$30.00',
    sharedTools: '−$30.00',
  },
  /** demo-numbers "budget and ledger": settledClips 12, each reservation committed 250 (PILOT.clipCostMinor). */
  clips: '12',
  clipCost: '$2.50',
  /** demo-numbers "funnel" (code A01) and "per approach" (contributionMinor 4110, orders 6); "conversion" 0.025. PILOT.tour. */
  tour: {
    code: 'A01',
    views: '18,000',
    clicks: '300',
    sessions: '240',
    starts: '24',
    paid: '6',
    refunds: '1',
    earned: '$41.10',
    conversion: '2.5%',
  },
  /** demo-numbers "funnel" (code B01) and "per approach" (contributionMinor 9850, orders 10); "conversion" 0.0625. PILOT.worked. */
  worked: {
    code: 'B01',
    views: '6,000',
    clicks: '200',
    sessions: '160',
    starts: '26',
    paid: '10',
    refunds: '0',
    earned: '$98.50',
    conversion: '6.25%',
  },
  /** demo-numbers "per approach": unlinked 2270, unlinkedOrders 2. PILOT.unlinkedOrders. */
  unlinkedOrders: '2',
  unlinkedAmount: '$22.70',
  /** demo-numbers "budget and ledger": tiles capMinor 9900, fixedMinor 3000, workMinor 3000, uncommittedMinor 3900. PILOT.capMinor, PILOT.fixedMinor. */
  budget: {
    cap: '$99',
    sharedTools: '$30',
    clipsSpend: '$30',
    uncommitted: '$39',
  },
  /** demo-numbers "owner console": linkedOrders 16, paidOrders 18, budgetTile 3900, offersOnHold 1. */
  queue: {
    linked: '16 / 18',
    unusedBudget: '$39',
    offersOnHold: '1',
  },
} as const;

/** demo-numbers "owner console": the three queue items, word for word (chip, title, body, action). */
export const QUEUE_ITEMS = [
  {
    chip: 'HELD',
    tone: 'held',
    title: 'Price mismatch',
    body: 'The approved Monday Map offer is $12. The new checkout preview says $15. Two drafts mention the old price.',
    action: 'Review evidence',
  },
  {
    chip: 'REVIEW',
    tone: 'review',
    title: 'Next video test',
    body: 'Worked examples earned $98.50 after direct costs. Review one new storyboard before paying for a render.',
    action: 'Open storyboard',
  },
  {
    chip: 'DONE',
    tone: 'done',
    title: 'Two orders left unassigned',
    body: 'The ledger includes both paid orders. The system found no supported source link for either purchase.',
    action: 'Check attribution',
  },
] as const;

export interface PresenterFigures {
  readonly name: string;
  readonly views: string;
  readonly clicks: string;
  readonly orders: string;
  readonly production: string;
  /** Contribution: sales minus fees and production. */
  readonly left: string;
}

/** Views, clicks, orders and production: COMPARISON.presenters. Left after production: demo-numbers "presenter comparison" (contributionMinor 10620, 21335, 20090). */
const PRESENTERS: readonly PresenterFigures[] = [
  { name: 'Motivator', views: '120,000', clicks: '720', orders: '12', production: '$30.00', left: '$106.20' },
  { name: 'Relatable Friend', views: '68,000', clicks: '1,020', orders: '21', production: '$25.00', left: '$213.35' },
  { name: 'Expert', views: '42,000', clicks: '840', orders: '34', production: '$185.00', left: '$200.90' },
];

/** The H1 presenter comparison (sample workspace "Presenter comparison (sample)"), in the page's row order. */
export const COMPARISON_FIGURES = {
  /** COMPARISON_PERIOD '2026-12'. */
  period: 'December 2026',
  /** demo-numbers "presenter comparison": feesMinor = orders × 65. */
  feePerOrder: '$0.65',
  /** demo-numbers "presenter comparison": leaders[0].gapMinor 1245, narrow. */
  gap: '$12.45',
  presenters: PRESENTERS,
} as const;

/** "$1,234.50" or "120,000" → 1234.5 or 120000. For bar lengths only; never printed. */
export function amountOf(figure: string): number {
  return Number(figure.replace(/[^0-9.]/g, ''));
}
