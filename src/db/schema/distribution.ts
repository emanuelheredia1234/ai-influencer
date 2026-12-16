import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { Channel, EvidenceLabel, PublicationDisclosure } from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId } from './core';
import { campaigns, creatives } from './creative';

/**
 * One release of one creative to one placement. The release record of REQUIREMENTS C5 / D3:
 * approved render, post ID when available, platform, placement, link ID, spend and status.
 */
export const publications = pgTable(
  'publications',
  {
    id: pk(),
    workspaceId: workspaceId(),
    campaignId: text('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    creativeId: text('creative_id')
      .notNull()
      .references(() => creatives.id, { onDelete: 'cascade' }),
    renderId: text('render_id').notNull(),
    /** Null for export-only releases. */
    connectedAccountId: text('connected_account_id'),
    channel: text('channel').$type<Channel>().notNull(),
    /** Short code used in traces, e.g. P1. */
    placementCode: text('placement_code').notNull(),
    /** Where the clickable link lives: profile_link, description, story_link, email_body, page… */
    placement: text('placement').notNull().default('profile_link'),
    /** export = owner posts natively; direct/scheduled = via Upload-Post on a proven account. */
    mode: text('mode').$type<'export' | 'direct' | 'scheduled'>().notNull().default('export'),
    title: text('title').notNull().default(''),
    postText: text('post_text').notNull().default(''),
    linkId: text('link_id'),
    disclosure: jsonb('disclosure').$type<PublicationDisclosure>().notNull(),
    /** Provider- and platform-specific options sent with the upload. */
    platformOptions: jsonb('platform_options').$type<Record<string, unknown>>().notNull().default({}),
    scheduledAt: ts('scheduled_at'),
    /** Hash over post text, media hash, account, link, scheduled time and disclosure (D3). */
    contentHash: text('content_hash').notNull(),
    approvalId: text('approval_id'),
    status: text('status')
      .$type<
        | 'draft'
        | 'awaiting_approval'
        | 'approved'
        | 'queued'
        | 'publishing'
        | 'scheduled'
        | 'published'
        | 'exported'
        | 'verified'
        | 'failed'
        | 'unclear'
        | 'cancelled'
        | 'on_hold'
      >()
      .notNull()
      .default('draft'),
    /** Sent to the provider so a retry can never create a second post. */
    idempotencyKey: text('idempotency_key').notNull(),
    providerRequestId: text('provider_request_id'),
    providerJobId: text('provider_job_id'),
    platformPostId: text('platform_post_id'),
    platformUrl: text('platform_url'),
    /** Normalised provider outcome: warnings, inbox fallback, late post id, error code. */
    providerResult: jsonb('provider_result').$type<Record<string, unknown>>().notNull().default({}),
    /** True when this release is the account's access test (private / draft visibility). */
    isAccessTest: boolean('is_access_test').notNull().default(false),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    spendMinor: integer('spend_minor').notNull().default(0),
    submittedAt: ts('submitted_at'),
    publishedAt: ts('published_at'),
    verifiedAt: ts('verified_at'),
    verifiedBy: text('verified_by'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('publications_idem_uq').on(t.workspaceId, t.idempotencyKey),
    index('publications_campaign_idx').on(t.workspaceId, t.campaignId),
    index('publications_status_idx').on(t.workspaceId, t.status),
  ],
);

/** Aggregate counts supplied by the platforms (views are never per-viewer). */
export const platformMetrics = pgTable(
  'platform_metrics',
  {
    id: pk(),
    workspaceId: workspaceId(),
    publicationId: text('publication_id')
      .notNull()
      .references(() => publications.id, { onDelete: 'cascade' }),
    capturedAt: ts('captured_at').notNull().defaultNow(),
    views: integer('views'),
    likes: integer('likes'),
    comments: integer('comments'),
    shares: integer('shares'),
    label: text('label').$type<EvidenceLabel>().notNull().default('observed'),
    raw: jsonb('raw').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index('platform_metrics_pub_idx').on(t.workspaceId, t.publicationId, t.capturedAt)],
);

/** Reply drafts prepared by the distribution workflow; a person always sends them. */
export const replyDrafts = pgTable(
  'reply_drafts',
  {
    id: pk(),
    workspaceId: workspaceId(),
    publicationId: text('publication_id'),
    campaignId: text('campaign_id'),
    /** The question or objection being answered, with names removed. */
    question: text('question').notNull(),
    draft: text('draft').notNull(),
    claimIds: jsonb('claim_ids').$type<string[]>().notNull().default([]),
    status: text('status').$type<'draft' | 'used' | 'discarded'>().notNull().default('draft'),
    createdAt: createdAt(),
  },
  (t) => [index('reply_drafts_ws_idx').on(t.workspaceId, t.campaignId)],
);
