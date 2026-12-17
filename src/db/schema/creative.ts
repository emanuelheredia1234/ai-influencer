import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type {
  CampaignPlan,
  Channel,
  ChecklistItem,
  CommercialRelationship,
  CreativeAngle,
  PresenterArchetype,
  PrimaryOutcome,
  StoryboardScene,
} from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId } from './core';
import { products } from './evidence';

/* ───────────── presenter and creative ───────────── */

export const presenters = pgTable(
  'presenters',
  {
    id: pk(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    /** Short code used in traces, e.g. N1. */
    code: text('code').notNull(),
    archetype: text('archetype').$type<PresenterArchetype>().notNull().default('custom'),
    tagline: text('tagline').notNull().default(''),
    /** What the viewer sees, and when to test this host (REQUIREMENTS P2). */
    viewerSees: text('viewer_sees').notNull().default(''),
    whenToTest: text('when_to_test').notNull().default(''),
    /** Presenters are fictional AI hosts and are always disclosed as such. */
    isFictional: boolean('is_fictional').notNull().default(true),
    status: text('status').$type<'proposed' | 'active' | 'retired'>().notNull().default('proposed'),
    currentVersionId: text('current_version_id'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('presenters_ws_code_uq').on(t.workspaceId, t.code)],
);

/** Reusable character profile revision (REQUIREMENTS P3). */
export const presenterVersions = pgTable(
  'presenter_versions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    presenterId: text('presenter_id')
      .notNull()
      .references(() => presenters.id, { onDelete: 'cascade' }),
    revisionNo: integer('revision_no').notNull(),
    appearance: text('appearance').notNull().default(''),
    voiceStyle: text('voice_style').notNull().default(''),
    sourceMaterialRule: text('source_material_rule').notNull().default(''),
    continuityCheck: text('continuity_check').notNull().default(''),
    /** captions_only needs no voice grant. A licensed or generated voice does. */
    voiceMode: text('voice_mode').$type<'captions_only' | 'licensed_voice'>().notNull().default('captions_only'),
    voiceGrantId: text('voice_grant_id'),
    likenessGrantId: text('likeness_grant_id'),
    referenceAssetIds: jsonb('reference_asset_ids').$type<string[]>().notNull().default([]),
    renderingSettings: jsonb('rendering_settings').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status')
      .$type<'draft' | 'approved' | 'retired' | 'on_hold'>()
      .notNull()
      .default('draft'),
    approvedBy: text('approved_by'),
    approvedAt: ts('approved_at'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('presenter_versions_no_uq').on(t.presenterId, t.revisionNo)],
);

/** Host ↔ offer pairing (REQUIREMENTS L4). */
export const assignments = pgTable(
  'assignments',
  {
    id: pk(),
    workspaceId: workspaceId(),
    presenterId: text('presenter_id')
      .notNull()
      .references(() => presenters.id, { onDelete: 'cascade' }),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    audience: text('audience').notNull().default(''),
    angle: text('angle').notNull().default(''),
    commercialRelationship: text('commercial_relationship')
      .$type<CommercialRelationship>()
      .notNull()
      .default('seller_owned'),
    allowedChannels: jsonb('allowed_channels').$type<Channel[]>().notNull().default([]),
    reviewExpiresAt: ts('review_expires_at'),
    status: text('status')
      .$type<'proposed' | 'approved' | 'expired' | 'revoked'>()
      .notNull()
      .default('proposed'),
    approvedBy: text('approved_by'),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('assignments_pair_uq').on(t.workspaceId, t.presenterId, t.productId)],
);

/** Every campaign selects one offer version, one presenter version and a primary outcome (L1). */
export const campaigns = pgTable(
  'campaigns',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    offerVersionId: text('offer_version_id'),
    presenterVersionId: text('presenter_version_id'),
    name: text('name').notNull(),
    /** Short code used in traces, e.g. C1. */
    code: text('code').notNull(),
    primaryOutcome: text('primary_outcome').$type<PrimaryOutcome>().notNull().default('sales'),
    status: text('status')
      .$type<'preview' | 'draft' | 'active' | 'paused' | 'on_hold' | 'completed' | 'archived'>()
      .notNull()
      .default('preview'),
    landingPageId: text('landing_page_id'),
    /** Optional per-campaign ceiling inside the workspace cap. */
    budgetCapMinor: integer('budget_cap_minor'),
    noAds: boolean('no_ads').notNull().default(true),
    currency: text('currency').notNull().default('USD'),
    plan: jsonb('plan').$type<CampaignPlan>(),
    /** Stage of the "Build campaign preview" pipeline. */
    previewStatus: text('preview_status')
      .$type<'none' | 'queued' | 'researching' | 'drafting' | 'checking' | 'ready' | 'blocked' | 'failed'>()
      .notNull()
      .default('none'),
    previewNote: text('preview_note'),
    startsAt: ts('starts_at'),
    endsAt: ts('ends_at'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('campaigns_ws_code_uq').on(t.workspaceId, t.code), index('campaigns_product_idx').on(t.workspaceId, t.productId)],
);

export const creatives = pgTable(
  'creatives',
  {
    id: pk(),
    workspaceId: workspaceId(),
    campaignId: text('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    presenterVersionId: text('presenter_version_id'),
    /** Short code used in links and traces, e.g. B03. */
    code: text('code').notNull(),
    angle: text('angle').$type<CreativeAngle>().notNull(),
    title: text('title').notNull(),
    status: text('status')
      .$type<
        | 'draft'
        | 'in_review'
        | 'approved'
        | 'rendering'
        | 'rendered'
        | 'exported'
        | 'published'
        | 'on_hold'
        | 'rejected'
        | 'stale'
      >()
      .notNull()
      .default('draft'),
    currentScriptRevisionId: text('current_script_revision_id'),
    currentRenderId: text('current_render_id'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('creatives_campaign_code_uq').on(t.campaignId, t.code)],
);

/** Every script edit is a new revision; approvals bind to `contentHash`. */
export const scriptRevisions = pgTable(
  'script_revisions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    creativeId: text('creative_id')
      .notNull()
      .references(() => creatives.id, { onDelete: 'cascade' }),
    revisionNo: integer('revision_no').notNull(),
    storyboard: jsonb('storyboard').$type<StoryboardScene[]>().notNull().default([]),
    scriptText: text('script_text').notNull().default(''),
    captionCopy: text('caption_copy').notNull().default(''),
    ctaText: text('cta_text').notNull().default(''),
    disclosureText: text('disclosure_text').notNull().default(''),
    evidenceClaimIds: jsonb('evidence_claim_ids').$type<string[]>().notNull().default([]),
    offerVersionId: text('offer_version_id'),
    contentHash: text('content_hash').notNull(),
    origin: text('origin').$type<'ai' | 'owner' | 'regenerated'>().notNull().default('ai'),
    changeNote: text('change_note'),
    status: text('status')
      .$type<'draft' | 'approved' | 'rejected' | 'superseded' | 'on_hold'>()
      .notNull()
      .default('draft'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('script_revisions_no_uq').on(t.creativeId, t.revisionNo)],
);

export const renders = pgTable(
  'renders',
  {
    id: pk(),
    workspaceId: workspaceId(),
    creativeId: text('creative_id')
      .notNull()
      .references(() => creatives.id, { onDelete: 'cascade' }),
    scriptRevisionId: text('script_revision_id').notNull(),
    jobId: text('job_id'),
    /** `preparing`: generated presenter clips are being made; composition starts when all are in. */
    status: text('status')
      .$type<'preparing' | 'queued' | 'rendering' | 'succeeded' | 'failed' | 'cancelled' | 'blocked' | 'rejected'>()
      .notNull()
      .default('queued'),
    provider: text('provider').notNull().default('ffmpeg-local'),
    providerVersion: text('provider_version'),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
    videoAssetId: text('video_asset_id'),
    thumbnailAssetId: text('thumbnail_asset_id'),
    captionsSrtAssetId: text('captions_srt_asset_id'),
    captionsVttAssetId: text('captions_vtt_asset_id'),
    /** sha256 of the rendered video bytes. Approvals and publications bind to it. */
    renderHash: text('render_hash'),
    durationMs: integer('duration_ms'),
    width: integer('width'),
    height: integer('height'),
    costReservationId: text('cost_reservation_id'),
    /** Actual cost is kept even when the render failed (REQUIREMENTS R2 Operations). */
    actualCostMinor: integer('actual_cost_minor'),
    renderMs: integer('render_ms'),
    error: text('error'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    completedAt: ts('completed_at'),
  },
  (t) => [index('renders_creative_idx').on(t.workspaceId, t.creativeId)],
);

/** The provider operations plus `voice_line` (speech in the presenter's preset voice). */
export type PresenterGenerationOperation =
  | 'portrait_candidates'
  | 'identity_sheet'
  | 'portrait_set'
  | 'reference_view'
  | 'identity_training'
  | 'clip'
  | 'voice_line';

/**
 * One request to an outside presenter video service (presenter-video design §5.1): identity
 * stills, Soul ID training, talking clips and spoken lines. Written ahead of every paid call
 * (`submitting` is committed before anything is sent); one cost reservation per row. A
 * succeeded row is reused by its `outputKey` (the clip key for clips) at no cost.
 */
export const presenterGenerations = pgTable(
  'presenter_generations',
  {
    id: pk(),
    workspaceId: workspaceId(),
    presenterId: text('presenter_id').notNull(),
    presenterVersionId: text('presenter_version_id').notNull(),
    provider: text('provider').$type<'xai' | 'higgsfield' | 'simulator' | 'xai_tts'>().notNull(),
    operation: text('operation').$type<PresenterGenerationOperation>().notNull(),
    /** What the output is for: candidates, side, keyframe, portrait_set, training, voice_sample, voice_line, clip. */
    purpose: text('purpose').notNull(),
    scriptRevisionId: text('script_revision_id'),
    sceneId: text('scene_id'),
    /** The render that asked for it first (clips). Later renders reuse it through `outputKey`. */
    renderId: text('render_id'),
    /** What the output is: the clip key for clips, `<versionId>:<step>…` for identity work. */
    outputKey: text('output_key').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    /** Sent as Idempotency-Key where the provider supports it; our own dedupe key everywhere. */
    idempotencyKey: text('idempotency_key').notNull(),
    settingsHash: text('settings_hash').notNull(),
    /** What was asked, without bytes (media as `{ assetId, sha256 }`): every attempt rebuilds the operation from it. */
    opSpec: jsonb('op_spec').$type<Record<string, unknown>>().notNull(),
    /** sha256 of the stored request (path, query, body with media stand-ins). Empty until written ahead. */
    requestHash: text('request_hash').notNull().default(''),
    /** The exact request as sent, inline media replaced by `{ assetId, sha256 }`; never a secret. */
    requestBody: jsonb('request_body').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status')
      .$type<'reserved' | 'submitting' | 'submitted' | 'succeeded' | 'failed' | 'moderated' | 'cancelled' | 'unknown' | 'expired'>()
      .notNull()
      .default('reserved'),
    providerRequestId: text('provider_request_id'),
    /** Provider facts (model, correlation id, expiry), the quote used for settlement, webhook ids seen. */
    providerMeta: jsonb('provider_meta').$type<Record<string, unknown>>().notNull().default({}),
    costReservationId: text('cost_reservation_id'),
    quotedMinor: integer('quoted_minor').notNull(),
    quoteBasis: text('quote_basis').notNull(),
    actualMinor: integer('actual_minor'),
    costBasis: text('cost_basis').$type<'billed' | 'quoted' | 'modeled' | 'unbilled_estimate'>(),
    billedMicroUsd: integer('billed_micro_usd'),
    outputAssetIds: jsonb('output_asset_ids').$type<string[]>().notNull().default([]),
    /** Clip frames at 10, 50 and 90 % (continuity review). */
    stillAssetIds: jsonb('still_asset_ids').$type<string[]>().notNull().default([]),
    error: text('error'),
    submitStartedAt: ts('submit_started_at'),
    submittedAt: ts('submitted_at'),
    finishedAt: ts('finished_at'),
    deadlineAt: ts('deadline_at'),
    /** The job that currently drives it (a resumed generation gets a new job). */
    jobId: text('job_id'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('pgen_idem_uq').on(t.workspaceId, t.provider, t.idempotencyKey),
    uniqueIndex('pgen_attempt_uq').on(t.workspaceId, t.outputKey, t.attemptNo),
    index('pgen_request_idx').on(t.provider, t.providerRequestId),
    index('pgen_version_idx').on(t.workspaceId, t.presenterVersionId),
  ],
);

export type PresenterGenerationStatus = (typeof presenterGenerations.$inferSelect)['status'];

/** Independent quality review of a render (REQUIREMENTS C4, W1 Quality). */
export const qualityReviews = pgTable(
  'quality_reviews',
  {
    id: pk(),
    workspaceId: workspaceId(),
    creativeId: text('creative_id').notNull(),
    renderId: text('render_id'),
    scriptRevisionId: text('script_revision_id'),
    checklist: jsonb('checklist').$type<ChecklistItem[]>().notNull().default([]),
    status: text('status').$type<'pending' | 'passed' | 'blocked'>().notNull().default('pending'),
    blockingIssue: text('blocking_issue'),
    reviewedBy: text('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    createdAt: createdAt(),
  },
  (t) => [index('quality_reviews_creative_idx').on(t.workspaceId, t.creativeId)],
);
