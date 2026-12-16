import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { ConsentState, EvidenceLabel } from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId, workspaces } from './core';

/* ───────────── money and access ─────────────
 * The order, the delivery and the marketing credit are separate records (REQUIREMENTS §8).
 * Unique keys prevent repeated effects: a webhook delivered twice changes nothing.
 */

/** One local order per checkout intent. */
export const orders = pgTable(
  'orders',
  {
    id: pk(),
    workspaceId: workspaceId(),
    /** Human reference shown to the owner and the buyer, e.g. MM-001. */
    number: text('number').notNull(),
    /** Unguessable token for the public confirmation page. */
    publicToken: text('public_token').notNull(),
    /** Client-supplied idempotency key of the checkout intent. */
    intentKey: text('intent_key').notNull(),
    productId: text('product_id').notNull(),
    offerVersionId: text('offer_version_id').notNull(),
    landingPageId: text('landing_page_id'),
    /** The landing page version the checkout started from (with `sessionId`, rebuilds the session reference). */
    landingPageVersionId: text('landing_page_version_id'),
    /** Opaque marketing references captured at checkout start, only when consent permits. */
    linkId: text('link_id'),
    clickId: text('click_id'),
    campaignId: text('campaign_id'),
    creativeId: text('creative_id'),
    /** Pinned before the first provider call, so a retried checkout sends identical parameters. */
    checkoutExpiresAt: ts('checkout_expires_at'),
    /** Price, currency and version are resolved on the server at checkout start. */
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: text('status')
      .$type<'pending' | 'awaiting_payment' | 'paid' | 'failed' | 'expired' | 'cancelled'>()
      .notNull()
      .default('pending'),
    /** Sum of succeeded refunds. Partial refunds reduce the order value only by their amount. */
    refundedMinor: integer('refunded_minor').notNull().default(0),
    disputed: boolean('disputed').notNull().default(false),
    provider: text('provider').$type<'stripe' | 'mock'>().notNull(),
    providerAccount: text('provider_account'),
    providerSessionId: text('provider_session_id'),
    providerPaymentId: text('provider_payment_id'),
    providerChargeId: text('provider_charge_id'),
    checkoutUrl: text('checkout_url'),
    /** Personal data. Restricted to commerce code; never sent to models, analytics or URLs. */
    customerEmail: text('customer_email'),
    feeMinor: integer('fee_minor'),
    feeLabel: text('fee_label').$type<EvidenceLabel>().notNull().default('modeled'),
    /** Server-side campaign reference captured at checkout start, when consent permits. */
    sessionId: text('session_id'),
    consentState: text('consent_state').$type<ConsentState>().notNull().default('unset'),
    isTest: boolean('is_test').notNull().default(false),
    isDemo: boolean('is_demo').notNull().default(false),
    /**
     * The checkout was started by a signed-in member of this workspace (the owner testing their
     * own checkout). A test-mode payment outside the sample workspace delivers the file only then.
     */
    placedByMember: boolean('placed_by_member').notNull().default(false),
    paidAt: ts('paid_at'),
    failedAt: ts('failed_at'),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('orders_ws_number_uq').on(t.workspaceId, t.number),
    uniqueIndex('orders_public_token_uq').on(t.publicToken),
    uniqueIndex('orders_intent_uq').on(t.workspaceId, t.intentKey),
    uniqueIndex('orders_provider_session_uq').on(t.provider, t.providerSessionId),
    index('orders_payment_idx').on(t.provider, t.providerPaymentId),
    index('orders_status_idx').on(t.workspaceId, t.status, t.paidAt),
  ],
);

/**
 * Raw provider events, persisted before they are acknowledged (REQUIREMENTS O2).
 * Not tenant-scoped at insert time: the workspace is only known after matching the order.
 */
export const paymentEvents = pgTable(
  'payment_events',
  {
    id: pk(),
    /** Null until the event has been matched to an order. */
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<'stripe' | 'mock'>().notNull(),
    providerAccount: text('provider_account'),
    /**
     * Whose secret verified the event: a workspace's own webhook secret (that workspace id), or
     * null for the deployment's secret. An event is only ever adopted into its signer's workspace
     * (or any workspace when the deployment signed it).
     */
    signedWorkspaceId: text('signed_workspace_id'),
    providerEventId: text('provider_event_id').notNull(),
    type: text('type').notNull(),
    livemode: boolean('livemode').notNull().default(false),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    signatureVerified: boolean('signature_verified').notNull().default(false),
    status: text('status')
      .$type<'received' | 'processed' | 'ignored' | 'failed' | 'unmatched'>()
      .notNull()
      .default('received'),
    /** Number of times the provider delivered this event (first + duplicates). */
    deliveries: integer('deliveries').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    orderId: text('order_id'),
    error: text('error'),
    receivedAt: ts('received_at').notNull().defaultNow(),
    processedAt: ts('processed_at'),
  },
  (t) => [
    uniqueIndex('payment_events_provider_event_uq').on(t.provider, t.providerEventId),
    index('payment_events_order_idx').on(t.orderId),
    index('payment_events_status_idx').on(t.status, t.receivedAt),
  ],
);

/** Each successful refund is recorded once by its provider refund ID (REQUIREMENTS O5). */
export const refunds = pgTable(
  'refunds',
  {
    id: pk(),
    workspaceId: workspaceId(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<'stripe' | 'mock'>().notNull(),
    providerRefundId: text('provider_refund_id').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: text('status').$type<'pending' | 'succeeded' | 'failed' | 'canceled'>().notNull(),
    reason: text('reason'),
    providerCreatedAt: ts('provider_created_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Per workspace: a simulated provider reserves refund ids per workspace, and a refund
    // always belongs to an order of the same workspace.
    uniqueIndex('refunds_provider_uq').on(t.workspaceId, t.provider, t.providerRefundId),
    index('refunds_order_idx').on(t.workspaceId, t.orderId),
  ],
);

/** Disputes are tracked separately from refunds and reconciled with the processor. */
export const disputes = pgTable(
  'disputes',
  {
    id: pk(),
    workspaceId: workspaceId(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<'stripe' | 'mock'>().notNull(),
    providerDisputeId: text('provider_dispute_id').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    fundsWithdrawn: boolean('funds_withdrawn').notNull().default(false),
    openedAt: ts('opened_at'),
    closedAt: ts('closed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('disputes_provider_uq').on(t.workspaceId, t.provider, t.providerDisputeId)],
);

/** One entitlement per paid order and product version (REQUIREMENTS O4). */
export const entitlements = pgTable(
  'entitlements',
  {
    id: pk(),
    workspaceId: workspaceId(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: text('product_id').notNull(),
    offerVersionId: text('offer_version_id').notNull(),
    assetId: text('asset_id'),
    status: text('status').$type<'active' | 'revoked'>().notNull().default('active'),
    revokedReason: text('revoked_reason'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('entitlements_order_version_uq').on(t.orderId, t.offerVersionId)],
);

/** A short-lived download link. Reissues are new deliveries of the same entitlement, never new sales. */
export const deliveries = pgTable(
  'deliveries',
  {
    id: pk(),
    workspaceId: workspaceId(),
    entitlementId: text('entitlement_id')
      .notNull()
      .references(() => entitlements.id, { onDelete: 'cascade' }),
    orderId: text('order_id').notNull(),
    kind: text('kind').$type<'initial' | 'reissue'>().notNull(),
    channel: text('channel').$type<'confirmation_page' | 'email' | 'owner_reissue'>().notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: ts('expires_at').notNull(),
    issuedBy: text('issued_by').notNull(),
    issuedAt: ts('issued_at').notNull().defaultNow(),
    firstDownloadedAt: ts('first_downloaded_at'),
    downloadCount: integer('download_count').notNull().default(0),
  },
  (t) => [
    uniqueIndex('deliveries_token_uq').on(t.tokenHash),
    index('deliveries_entitlement_idx').on(t.workspaceId, t.entitlementId),
    // At most one initial delivery per entitlement: a repeated paid event delivers once.
    uniqueIndex('deliveries_initial_uq').on(t.entitlementId).where(sql`kind = 'initial'`),
  ],
);

/**
 * The payment ledger: the source of truth for revenue and listed costs.
 * `dedupeKey` makes every posting idempotent.
 */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: pk(),
    workspaceId: workspaceId(),
    occurredAt: ts('occurred_at').notNull(),
    /** Reporting month, YYYY-MM in the workspace timezone. */
    period: text('period').notNull(),
    kind: text('kind')
      .$type<
        | 'sale'
        | 'refund'
        | 'processing_fee'
        | 'production'
        | 'shared_tools'
        | 'commission'
        | 'commission_reversal'
        | 'dispute'
        | 'dispute_reversal'
        | 'ad_spend'
        | 'adjustment'
      >()
      .notNull(),
    /** Signed: revenue positive, costs and refunds negative. */
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    label: text('label').$type<EvidenceLabel>().notNull().default('observed'),
    orderId: text('order_id'),
    refundId: text('refund_id'),
    productId: text('product_id'),
    campaignId: text('campaign_id'),
    creativeId: text('creative_id'),
    presenterId: text('presenter_id'),
    jobId: text('job_id'),
    /** How a shared cost was allocated; common costs are allocated once (REQUIREMENTS L6). */
    allocationRule: text('allocation_rule'),
    memo: text('memo').notNull().default(''),
    dedupeKey: text('dedupe_key').notNull(),
    isDemo: boolean('is_demo').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('ledger_dedupe_uq').on(t.workspaceId, t.dedupeKey),
    index('ledger_period_idx').on(t.workspaceId, t.period, t.kind),
    index('ledger_order_idx').on(t.orderId),
  ],
);

/**
 * Orders or commissions reported by an external seller or affiliate network (REQUIREMENTS A2, O9).
 * Pending, approved and reversed are kept separate; reversals are preserved.
 */
export const sellerFeedRecords = pgTable(
  'seller_feed_records',
  {
    id: pk(),
    workspaceId: workspaceId(),
    connectedAccountId: text('connected_account_id'),
    productId: text('product_id').notNull(),
    /** The seller's reference for this order or commission. */
    referenceId: text('reference_id').notNull(),
    /** Our link ID if the seller passed it through; otherwise the record stays unassigned. */
    linkId: text('link_id'),
    kind: text('kind').$type<'order' | 'commission'>().notNull().default('commission'),
    status: text('status').$type<'pending' | 'approved' | 'reversed'>().notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    occurredAt: ts('occurred_at').notNull(),
    raw: jsonb('raw').$type<Record<string, unknown>>().notNull().default({}),
    importedAt: ts('imported_at').notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('seller_feed_ref_uq').on(t.workspaceId, t.productId, t.referenceId)],
);
