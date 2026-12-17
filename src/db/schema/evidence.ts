import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type {
  AllowedPreview,
  AudienceNote,
  ClaimDisposition,
  ClaimKind,
  CommercialRelationship,
  ConflictValue,
  DetectedPrice,
  FieldEvidence,
  InjectionFlag,
  Locator,
  ProductHealth,
  ProductKind,
  ProductMode,
} from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId } from './core';

/* ───────────── offer and evidence ───────────── */

export const products = pgTable(
  'products',
  {
    id: pk(),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    mode: text('mode').$type<ProductMode>().notNull().default('promotion'),
    kind: text('kind').$type<ProductKind>().notNull().default('document'),
    status: text('status')
      .$type<'draft' | 'active' | 'on_hold' | 'archived'>()
      .notNull()
      .default('draft'),
    ownerLabel: text('owner_label').notNull().default('Owner'),
    commercialRelationship: text('commercial_relationship')
      .$type<CommercialRelationship>()
      .notNull()
      .default('seller_owned'),
    /** current | changed | failed | overdue (REQUIREMENTS L3). */
    health: text('health').$type<ProductHealth>().notNull().default('current'),
    lastRefreshAt: ts('last_refresh_at'),
    lastRefreshOkAt: ts('last_refresh_ok_at'),
    currentOfferVersionId: text('current_offer_version_id'),
    /** Private asset delivered to buyers of the owned checkout. Never public. */
    deliverableAssetId: text('deliverable_asset_id'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('products_ws_slug_uq').on(t.workspaceId, t.slug)],
);

export const sources = pgTable(
  'sources',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'pdf' | 'docx' | 'text' | 'url' | 'image' | 'video'>().notNull(),
    /** file = product contents, checkout = destination/checkout page, page = other public page. */
    role: text('role').$type<'file' | 'checkout' | 'page' | 'supporting'>().notNull().default('file'),
    label: text('label').notNull(),
    url: text('url'),
    status: text('status')
      .$type<'current' | 'changed' | 'failed' | 'needs_review'>()
      .notNull()
      .default('current'),
    currentVersionId: text('current_version_id'),
    /** Last version a person reviewed; stays visible when a refresh fails (REQUIREMENTS L6). */
    reviewedVersionId: text('reviewed_version_id'),
    lastCheckedAt: ts('last_checked_at'),
    lastError: text('last_error'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('sources_product_idx').on(t.workspaceId, t.productId)],
);

/** A dated, hashed snapshot of a source. Claims point at a version, never at "the file". */
export const sourceVersions = pgTable(
  'source_versions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    sourceId: text('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    versionNo: integer('version_no').notNull(),
    contentHash: text('content_hash').notNull(),
    /** Private object key of the raw bytes (null for pasted text kept inline in segments). */
    storageKey: text('storage_key'),
    mime: text('mime'),
    byteSize: integer('byte_size').notNull().default(0),
    pageCount: integer('page_count'),
    title: text('title'),
    extractionStatus: text('extraction_status')
      .$type<'ok' | 'unreadable_scan' | 'failed' | 'needs_review'>()
      .notNull()
      .default('ok'),
    extractionNote: text('extraction_note'),
    detectedPrices: jsonb('detected_prices').$type<DetectedPrice[]>().notNull().default([]),
    /** Embedded instructions found in the text. Recorded as evidence, never obeyed. */
    injectionFlags: jsonb('injection_flags').$type<InjectionFlag[]>().notNull().default([]),
    fetchedAt: ts('fetched_at').notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('source_versions_no_uq').on(t.sourceId, t.versionNo)],
);

export const sourceSegments = pgTable(
  'source_segments',
  {
    id: pk(),
    workspaceId: workspaceId(),
    sourceVersionId: text('source_version_id')
      .notNull()
      .references(() => sourceVersions.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    locator: jsonb('locator').$type<Locator>().notNull(),
    text: text('text').notNull(),
  },
  (t) => [index('source_segments_version_idx').on(t.sourceVersionId, t.ordinal)],
);

export const offerVersions = pgTable(
  'offer_versions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    versionNo: integer('version_no').notNull(),
    status: text('status')
      .$type<'draft' | 'in_review' | 'approved' | 'superseded' | 'on_hold'>()
      .notNull()
      .default('draft'),
    title: text('title').notNull(),
    edition: text('edition'),
    summary: text('summary').notNull().default(''),
    audience: jsonb('audience').$type<AudienceNote[]>().notNull().default([]),
    task: text('task').notNull().default(''),
    contents: jsonb('contents').$type<string[]>().notNull().default([]),
    /** Price in minor units. Null while unknown or unresolved. */
    priceMinor: integer('price_minor'),
    currency: text('currency').notNull().default('USD'),
    renewalTerms: text('renewal_terms'),
    objections: jsonb('objections').$type<string[]>().notNull().default([]),
    brandVoice: text('brand_voice').notNull().default(''),
    checkoutUrl: text('checkout_url'),
    destinationKind: text('destination_kind')
      .$type<'owned_checkout' | 'landing_page' | 'external_link' | 'seller_feed'>()
      .notNull()
      .default('owned_checkout'),
    allowedPreview: jsonb('allowed_preview').$type<AllowedPreview>().notNull().default({ pages: [], assetIds: [] }),
    /** True while a price conflict is open: no draft may state the price (REQUIREMENTS E3). */
    priceCopySuppressed: boolean('price_copy_suppressed').notNull().default(false),
    /** Evidence per offer field, e.g. { price: {...}, contents: {...} }. */
    fieldEvidence: jsonb('field_evidence').$type<Record<string, FieldEvidence>>().notNull().default({}),
    origin: text('origin').$type<'ai' | 'owner' | 'import'>().notNull().default('ai'),
    createdBy: text('created_by').notNull(),
    approvedBy: text('approved_by'),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('offer_versions_no_uq').on(t.productId, t.versionNo)],
);

export const claims = pgTable(
  'claims',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    offerVersionId: text('offer_version_id'),
    statement: text('statement').notNull(),
    kind: text('kind').$type<ClaimKind>().notNull().default('content'),
    disposition: text('disposition').$type<ClaimDisposition>().notNull().default('needs_review'),
    dispositionNote: text('disposition_note'),
    /** Replacement wording when the disposition is "rewrite". */
    rewriteText: text('rewrite_text'),
    evidenceStatus: text('evidence_status')
      .$type<'supported' | 'unsupported' | 'conflict' | 'stale'>()
      .notNull()
      .default('unsupported'),
    reviewStatus: text('review_status')
      .$type<'proposed' | 'approved' | 'rejected' | 'restricted'>()
      .notNull()
      .default('proposed'),
    origin: text('origin').$type<'ai' | 'owner' | 'import'>().notNull().default('ai'),
    reviewedBy: text('reviewed_by'),
    reviewedAt: ts('reviewed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('claims_product_idx').on(t.workspaceId, t.productId)],
);

export const claimEvidence = pgTable(
  'claim_evidence',
  {
    id: pk(),
    workspaceId: workspaceId(),
    claimId: text('claim_id')
      .notNull()
      .references(() => claims.id, { onDelete: 'cascade' }),
    sourceVersionId: text('source_version_id')
      .notNull()
      .references(() => sourceVersions.id, { onDelete: 'cascade' }),
    locator: jsonb('locator').$type<Locator>().notNull(),
    excerpt: text('excerpt').notNull(),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [index('claim_evidence_claim_idx').on(t.claimId)],
);

export const conflicts = pgTable(
  'conflicts',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    offerVersionId: text('offer_version_id'),
    kind: text('kind')
      .$type<'price_mismatch' | 'currency_mismatch' | 'content_mismatch' | 'destination_invalid' | 'rights_missing'>()
      .notNull(),
    field: text('field').notNull(),
    values: jsonb('values').$type<ConflictValue[]>().notNull().default([]),
    status: text('status').$type<'open' | 'resolved'>().notNull().default('open'),
    resolution: jsonb('resolution').$type<{ chosenValue?: string; note?: string }>(),
    resolvedBy: text('resolved_by'),
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [index('conflicts_product_idx').on(t.workspaceId, t.productId, t.status)],
);

/**
 * A stored file or derived media object. `publicOk` is the single gate for anything that may
 * appear in a public render or page: paid files stay private (REQUIREMENTS E6).
 */
export const assets = pgTable(
  'assets',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id'),
    kind: text('kind')
      .$type<
        | 'source_file'
        | 'sample_page'
        | 'photo'
        | 'screenshot'
        | 'clip'
        | 'music'
        | 'reference_image'
        | 'thumbnail'
        | 'render'
        | 'captions'
        | 'export'
        | 'sample_doc'
        /** Generated realistic presenter stills: candidates, references, keyframes, clip stills. Private. */
        | 'presenter_still'
        /** A generated presenter clip (MP4), as the provider delivered it. Private. */
        | 'presenter_clip'
        /** An approved line spoken in the presenter's preset voice (48 kHz WAV). Private. */
        | 'voice_line'
      >()
      .notNull(),
    label: text('label').notNull().default(''),
    storageKey: text('storage_key').notNull(),
    mime: text('mime').notNull(),
    byteSize: integer('byte_size').notNull().default(0),
    sha256: text('sha256').notNull(),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    publicOk: boolean('public_ok').notNull().default(false),
    rightsGrantId: text('rights_grant_id'),
    sourceVersionId: text('source_version_id'),
    pageNo: integer('page_no'),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('assets_ws_product_idx').on(t.workspaceId, t.productId, t.kind)],
);

/* ───────────── product creation mode (REQUIREMENTS §11) ───────────── */

export const concepts = pgTable(
  'concepts',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    problem: text('problem').notNull().default(''),
    sampleQuestion: text('sample_question').notNull().default(''),
    sampleQuestionIsHypothetical: boolean('sample_question_is_hypothetical').notNull().default(true),
    sampleDescription: text('sample_description').notNull().default(''),
    decisionRule: text('decision_rule').notNull().default(''),
    alternatives: jsonb('alternatives').$type<{ name: string; note: string; url?: string }[]>().notNull().default([]),
    missingFeature: text('missing_feature').notNull().default(''),
    validation: text('validation')
      .$type<'unvalidated' | 'testing' | 'validated' | 'dropped'>()
      .notNull()
      .default('unvalidated'),
    stage: text('stage')
      .$type<'collect' | 'choose' | 'sample' | 'test' | 'release' | 'released'>()
      .notNull()
      .default('collect'),
    sampleAssetId: text('sample_asset_id'),
    /** Public slug of the private sample page shared with a small group. */
    sampleSlug: text('sample_slug'),
    termsReviewed: boolean('terms_reviewed').notNull().default(false),
    deliveryReviewed: boolean('delivery_reviewed').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('concepts_product_uq').on(t.productId), uniqueIndex('concepts_sample_slug_uq').on(t.sampleSlug)],
);

export const requestThemes = pgTable(
  'request_themes',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id'),
    /** The task people are trying to finish. */
    task: text('task').notNull(),
    summary: text('summary').notNull().default(''),
    status: text('status').$type<'open' | 'chosen' | 'dismissed'>().notNull().default('open'),
    createdAt: createdAt(),
  },
  (t) => [index('request_themes_ws_idx').on(t.workspaceId)],
);

export const requestEvidence = pgTable(
  'request_evidence',
  {
    id: pk(),
    workspaceId: workspaceId(),
    themeId: text('theme_id').references(() => requestThemes.id, { onDelete: 'set null' }),
    kind: text('kind').$type<'comment' | 'support' | 'survey' | 'interview'>().notNull(),
    /** Stored with names and contact details removed (REQUIREMENTS N1). */
    text: text('text').notNull(),
    sourceLabel: text('source_label').notNull().default(''),
    permitted: boolean('permitted').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('request_evidence_theme_idx').on(t.workspaceId, t.themeId)],
);

/** Sample opens, voluntary sign-ups and full-product requests are tracked separately (N4). */
export const demandSignals = pgTable(
  'demand_signals',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'sample_open' | 'signup' | 'full_request' | 'interview' | 'stopped_halfway'>().notNull(),
    note: text('note'),
    isTest: boolean('is_test').notNull().default(false),
    occurredAt: ts('occurred_at').notNull().defaultNow(),
  },
  (t) => [index('demand_signals_product_idx').on(t.workspaceId, t.productId, t.kind)],
);

/** Waitlist sign-ups. Personal data: restricted access, never sent to models or analytics. */
export const signups = pgTable(
  'signups',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    wantsFullProduct: boolean('wants_full_product').notNull().default(false),
    createdAt: createdAt(),
    unsubscribedAt: ts('unsubscribed_at'),
  },
  (t) => [uniqueIndex('signups_product_email_uq').on(t.productId, t.email)],
);
