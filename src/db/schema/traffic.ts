import { boolean, index, integer, jsonb, pgTable, real, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { ConsentMode, ConsentState, EvidenceLabel, ExperimentResult, LandingContent, UtmFields } from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId } from './core';

/* ───────────── traffic and tests ───────────── */

/** First-party landing page the owner controls. Slug is globally unique (public URL /p/<slug>). */
export const landingPages = pgTable(
  'landing_pages',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id').notNull(),
    offerVersionId: text('offer_version_id').notNull(),
    slug: text('slug').notNull(),
    status: text('status')
      .$type<'draft' | 'published' | 'on_hold' | 'archived'>()
      .notNull()
      .default('draft'),
    /** The version served to visitors outside a running test. */
    currentVersionId: text('current_version_id'),
    /** Previously served version, kept for one-click rollback (REQUIREMENTS release 04). */
    previousVersionId: text('previous_version_id'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('landing_pages_slug_uq').on(t.slug)],
);

export const landingPageVersions = pgTable(
  'landing_page_versions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    landingPageId: text('landing_page_id')
      .notNull()
      .references(() => landingPages.id, { onDelete: 'cascade' }),
    versionNo: integer('version_no').notNull(),
    /** Human label, e.g. "A" or "B". */
    label: text('label').notNull(),
    content: jsonb('content').$type<LandingContent>().notNull(),
    /**
     * The offer version this page version sells. Publishing a version moves the page to its
     * offer, so a page keeps its slug and links when its offer is replaced. Null: the page's offer.
     */
    offerVersionId: text('offer_version_id'),
    claimIds: jsonb('claim_ids').$type<string[]>().notNull().default([]),
    contentHash: text('content_hash').notNull(),
    status: text('status')
      .$type<'draft' | 'approved' | 'retired' | 'on_hold'>()
      .notNull()
      .default('draft'),
    createdBy: text('created_by').notNull(),
    approvedBy: text('approved_by'),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('landing_page_versions_no_uq').on(t.landingPageId, t.versionNo)],
);

/**
 * A tracked redirect: /go/<slug>. One per distinct clickable placement (REQUIREMENTS A1).
 * Only opaque IDs are stored; no personal data.
 */
export const links = pgTable(
  'links',
  {
    id: pk(),
    workspaceId: workspaceId(),
    /** Globally unique public slug, e.g. mm-b03. */
    slug: text('slug').notNull(),
    /** Short code used in traces, e.g. L1. */
    code: text('code').notNull(),
    campaignId: text('campaign_id'),
    creativeId: text('creative_id'),
    presenterId: text('presenter_id'),
    publicationId: text('publication_id'),
    channel: text('channel'),
    placement: text('placement').notNull().default('profile_link'),
    /**
     * placement = one creative, one placement (creative credit).
     * profile_shared = shared bio link: profile credit only (REQUIREMENTS A5).
     */
    kind: text('kind').$type<'placement' | 'profile_shared' | 'test'>().notNull().default('placement'),
    destinationKind: text('destination_kind').$type<'landing_page' | 'external'>().notNull(),
    landingPageId: text('landing_page_id'),
    destinationUrl: text('destination_url'),
    utm: jsonb('utm').$type<UtmFields>().notNull(),
    status: text('status').$type<'active' | 'disabled' | 'on_hold'>().notNull().default('active'),
    /** Result of the last destination check (status code, final URL, price seen). */
    destinationCheck: jsonb('destination_check')
      .$type<{ ok: boolean; checkedAt: string; status?: number; finalUrl?: string; note?: string }>(),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('links_slug_uq').on(t.slug), index('links_campaign_idx').on(t.workspaceId, t.campaignId)],
);

export const clicks = pgTable(
  'clicks',
  {
    id: pk(),
    workspaceId: workspaceId(),
    linkId: text('link_id')
      .notNull()
      .references(() => links.id, { onDelete: 'cascade' }),
    occurredAt: ts('occurred_at').notNull().defaultNow(),
    /** Previews, bots and prefetches are flagged and filtered out of click totals. */
    classification: text('classification')
      .$type<'human' | 'bot' | 'preview' | 'prefetch' | 'test'>()
      .notNull()
      .default('human'),
    device: text('device').$type<'mobile' | 'tablet' | 'desktop' | 'unknown'>().notNull().default('unknown'),
    referrerHost: text('referrer_host'),
  },
  (t) => [index('clicks_link_time_idx').on(t.workspaceId, t.linkId, t.occurredAt)],
);

/** A permitted browser session on a first-party page. Created only when consent allows it. */
export const visitorSessions = pgTable(
  'visitor_sessions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    /** sha256 of the opaque cookie token. */
    tokenHash: text('token_hash').notNull(),
    /** Stable anonymous visitor key (hash), used to count distinct measured visitors. */
    visitorKey: text('visitor_key').notNull(),
    landingPageId: text('landing_page_id'),
    firstClickId: text('first_click_id'),
    lastClickId: text('last_click_id'),
    lastClickAt: ts('last_click_at'),
    experimentId: text('experiment_id'),
    variantVersionId: text('variant_version_id'),
    consent: text('consent').$type<ConsentState>().notNull().default('unset'),
    /**
     * The workspace's consent mode when the visitor's answer was recorded. Whether measurement
     * was permitted is judged by this, not by today's setting. Null on rows from before it was
     * stored (the workspace's current mode applies then).
     */
    consentMode: text('consent_mode').$type<ConsentMode>(),
    device: text('device').$type<'mobile' | 'tablet' | 'desktop' | 'unknown'>().notNull().default('unknown'),
    isTest: boolean('is_test').notNull().default(false),
    startedAt: ts('started_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('visitor_sessions_token_uq').on(t.tokenHash),
    index('visitor_sessions_page_idx').on(t.workspaceId, t.landingPageId, t.startedAt),
  ],
);

/** Every click a session arrived through, so first touch and last eligible click can both be found. */
export const sessionClicks = pgTable(
  'session_clicks',
  {
    id: pk(),
    workspaceId: workspaceId(),
    sessionId: text('session_id')
      .notNull()
      .references(() => visitorSessions.id, { onDelete: 'cascade' }),
    clickId: text('click_id').notNull(),
    linkId: text('link_id').notNull(),
    occurredAt: ts('occurred_at').notNull(),
  },
  (t) => [uniqueIndex('session_clicks_uq').on(t.sessionId, t.clickId)],
);

export const events = pgTable(
  'events',
  {
    id: pk(),
    workspaceId: workspaceId(),
    sessionId: text('session_id'),
    landingPageId: text('landing_page_id'),
    variantVersionId: text('variant_version_id'),
    experimentId: text('experiment_id'),
    linkId: text('link_id'),
    type: text('type')
      .$type<
        | 'pageview'
        | 'exposure'
        | 'scroll_25'
        | 'scroll_50'
        | 'scroll_75'
        | 'scroll_100'
        | 'sample_click'
        | 'cta_click'
        | 'checkout_start'
        | 'page_error'
      >()
      .notNull(),
    /** Client-generated id so a retried beacon is stored once. */
    clientEventId: text('client_event_id').notNull(),
    meta: jsonb('meta').$type<Record<string, string | number | boolean>>().notNull().default({}),
    occurredAt: ts('occurred_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('events_client_uq').on(t.workspaceId, t.clientEventId),
    index('events_page_type_idx').on(t.workspaceId, t.landingPageId, t.type, t.occurredAt),
    index('events_session_idx').on(t.sessionId),
  ],
);

/** A controlled landing page test with a stopping rule defined before launch (REQUIREMENTS X2). */
export const experiments = pgTable(
  'experiments',
  {
    id: pk(),
    workspaceId: workspaceId(),
    landingPageId: text('landing_page_id')
      .notNull()
      .references(() => landingPages.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    hypothesis: text('hypothesis').notNull().default(''),
    controlVersionId: text('control_version_id').notNull(),
    variantVersionId: text('variant_version_id').notNull(),
    splitPercent: integer('split_percent').notNull().default(50),
    /** Defined before launch. */
    baselineRate: real('baseline_rate').notNull(),
    minDetectableEffect: real('min_detectable_effect').notNull(),
    sampleSizePerArm: integer('sample_size_per_arm').notNull(),
    maxDurationDays: integer('max_duration_days').notNull(),
    purchaseWindowDays: integer('purchase_window_days').notNull().default(7),
    /** Pause the test when clicks arrive but no page events have been seen for this long (X4). */
    trackingLossMinutes: integer('tracking_loss_minutes').notNull().default(120),
    estimatedCostMinor: integer('estimated_cost_minor').notNull().default(0),
    status: text('status')
      .$type<'draft' | 'running' | 'paused' | 'waiting_window' | 'ready_to_decide' | 'decided' | 'rolled_back'>()
      .notNull()
      .default('draft'),
    pauseReason: text('pause_reason'),
    startedAt: ts('started_at'),
    exposureEndedAt: ts('exposure_ended_at'),
    result: jsonb('result').$type<ExperimentResult>(),
    decision: text('decision').$type<'keep_original' | 'ship_variant' | 'inconclusive'>(),
    decisionNote: text('decision_note'),
    decidedBy: text('decided_by'),
    decidedAt: ts('decided_at'),
    /** Version restored by a rollback. */
    rollbackVersionId: text('rollback_version_id'),
    ownerUserId: text('owner_user_id').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('experiments_page_idx').on(t.workspaceId, t.landingPageId, t.status)],
);

/** Marketing credit for an order. Separate from the order and the delivery; one row per order. */
export const attributions = pgTable(
  'attributions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    orderId: text('order_id').notNull(),
    ruleVersion: text('rule_version').notNull(),
    /** creative = a specific placement link; profile = shared bio link; none = unlinked. */
    creditKind: text('credit_kind').$type<'creative' | 'profile' | 'none'>().notNull(),
    label: text('label').$type<EvidenceLabel>().notNull(),
    linkId: text('link_id'),
    clickId: text('click_id'),
    campaignId: text('campaign_id'),
    creativeId: text('creative_id'),
    presenterId: text('presenter_id'),
    publicationId: text('publication_id'),
    firstTouchLinkId: text('first_touch_link_id'),
    firstTouchClickId: text('first_touch_click_id'),
    experimentId: text('experiment_id'),
    variantVersionId: text('variant_version_id'),
    /** Why the order is linked or unlinked, in plain words. */
    reason: text('reason').notNull(),
    /**
     * Machine reason: `last_click` / `profile_click` when linked; `no_session`,
     * `no_eligible_click`, `consent_declined` or `outside_window` when unlinked.
     */
    reasonCode: text('reason_code')
      .$type<'last_click' | 'profile_click' | 'no_session' | 'no_eligible_click' | 'consent_declined' | 'outside_window'>()
      .notNull()
      .default('no_session'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('attributions_order_uq').on(t.orderId),
    index('attributions_creative_idx').on(t.workspaceId, t.creativeId),
  ],
);
