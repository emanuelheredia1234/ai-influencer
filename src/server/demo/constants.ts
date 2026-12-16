/**
 * Fixed facts of the demo workspace: names, the sample calendar and the figures the seeded
 * month must reproduce (REQUIREMENTS M5, B2, B4, H1, Q2). Everything here is sample data.
 */
import { MINUTE } from '@/lib/time';

export const DEMO_WORKSPACE_NAME = 'Monday Map (sample)';
export const DEMO_WORKSPACE_SLUG = 'monday-map-sample';

/**
 * The presenter comparison of H1 lives in a second sample workspace: the measurement funnel
 * shows a video's lifetime platform views in every later month, so comparison videos in the
 * Monday Map workspace would add their views to the pilot's tracked total (24,000).
 */
export const COMPARISON_WORKSPACE_NAME = 'Presenter comparison (sample)';
export const COMPARISON_WORKSPACE_SLUG = 'presenter-comparison-sample';

/** The account that "owns" the sample workspace. It has no usable password and never signs in. */
export const DEMO_OWNER_EMAIL = 'sample-owner@demo.invalid';
export const DEMO_OWNER_NAME = 'Sample owner';

/**
 * Activity entries written first and last: between them the seed is running, and the job
 * queue keeps general workers away from the sample (core reads them too).
 */
export { DEMO_SEEDED_ACTION, DEMO_SEEDING_ACTION } from '@/server/core';

/**
 * A crashed seed leaves a workspace without the completion entry. Younger than this, another
 * process is probably still seeding it; older, it is removed and seeded again.
 */
export const DEMO_SEED_STALE_MS = 15 * MINUTE;

/*
 * The sample calendar (UTC). Both sample workspaces show December 2026, the blueprint's month.
 * The demo's clock stops at DEMO_NOW.
 */
export const PILOT_PERIOD = '2026-12';
export const COMPARISON_PERIOD = '2026-12';

const at = (iso: string) => new Date(iso);

export const TIMELINE = {
  /** Product import, claim review, the offer, presenters and campaign C1. */
  setup: at('2026-11-23T15:00:00.000Z'),
  /** H1 comparison (its own workspace). */
  comparisonSetup: at('2026-12-01T15:00:00.000Z'),
  comparisonStart: at('2026-12-02T15:00:00.000Z'),
  comparisonEnd: at('2026-12-14T22:00:00.000Z'),
  /** December pilot: budget, presenter, campaign, renders and posts. */
  pilotSetup: at('2026-12-01T15:00:00.000Z'),
  /** First and last click of the pilot's traffic. */
  trafficStart: at('2026-12-02T16:00:00.000Z'),
  trafficEnd: at('2026-12-14T20:00:00.000Z'),
  /** The full refund of one product-tour order. */
  refundAt: at('2026-12-15T10:00:00.000Z'),
  /** Platform views captured. */
  viewsCapturedAt: at('2026-12-15T14:00:00.000Z'),
  /** The checkout preview with the new price is imported (Q3 price mismatch). */
  priceCheckAt: at('2026-12-15T16:00:00.000Z'),
  /** Next storyboard drafted (Q3 "Next video test"). */
  nextStoryboardAt: at('2026-12-15T17:00:00.000Z'),
} as const;

/** The clock of the seeded workspace stops here. */
export const DEMO_NOW = at('2026-12-15T18:00:00.000Z');


/** Monday Map pilot figures (REQUIREMENTS M5, B2, B4). */
export const PILOT = {
  priceMinor: 1200,
  currency: 'USD',
  capMinor: 9900,
  fixedMinor: 3000,
  clipsPerApproach: 6,
  clipCostMinor: 250,
  tour: { views: 18_000, clicks: 300, excludedClicks: 5, sessions: 240, visitors: 216, starts: 24, paid: 6, refunds: 1 },
  worked: { views: 6_000, clicks: 200, excludedClicks: 3, sessions: 160, visitors: 144, starts: 26, paid: 10, refunds: 0 },
  unlinkedOrders: 2,
  /** Checkout price shown by the new checkout preview (Q3). */
  checkoutPreviewPriceMinor: 1500,
} as const;

/** H1 presenter comparison: sample presenters with their own figures ($12 per sale, no refunds). */
export const COMPARISON = {
  capMinor: 30000,
  fixedMinor: 0,
  presenters: [
    {
      key: 'expert',
      name: 'Expert',
      tagline: 'Explains the planner like a professional organizer would.',
      views: 42_000,
      clicks: 840,
      orders: 34,
      mediaCostMinor: 18500,
    },
    {
      key: 'friend',
      name: 'Relatable Friend',
      tagline: 'Talks through a busy week the way a friend would.',
      views: 68_000,
      clicks: 1_020,
      orders: 21,
      mediaCostMinor: 2500,
    },
    {
      key: 'motivator',
      name: 'Motivator',
      tagline: 'High-energy reminder to plan the week before it starts.',
      views: 120_000,
      clicks: 720,
      orders: 12,
      mediaCostMinor: 3000,
    },
  ],
} as const;

/** Share of a presenter's clicks that became measured sessions in the comparison month. */
export const COMPARISON_SESSION_SHARE = 0.5;
