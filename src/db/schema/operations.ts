import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { ActorType, AttentionKind, JobCategory, WorkflowName } from '../types';
import { createdAt, pk, ts, updatedAt, workspaceId, workspaces } from './core';

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType() {
    return 'bytea';
  },
  fromDriver(value) {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
});

/* ───────────── operations ───────────── */

/**
 * Monthly operating limit. `reservedMinor` and `spentMinor` only change through the atomic
 * statements in src/server/core/budget.ts so the balance can never go below zero.
 * Invariant: fixedMinor + reservedMinor + spentMinor + ceil(ai_usage.spendMicros / 10000) <= capMinor
 * whenever something is reserved (model usage itself is recorded even past the limit).
 */
export const budgets = pgTable(
  'budgets',
  {
    id: pk(),
    workspaceId: workspaceId(),
    /** YYYY-MM. A future month requires its own budget. */
    period: text('period').notNull(),
    currency: text('currency').notNull().default('USD'),
    capMinor: integer('cap_minor').notNull(),
    /** Fixed tools committed for the month. */
    fixedMinor: integer('fixed_minor').notNull().default(0),
    reservedMinor: integer('reserved_minor').notNull().default(0),
    spentMinor: integer('spent_minor').notNull().default(0),
    approvedBy: text('approved_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('budgets_ws_period_uq').on(t.workspaceId, t.period)],
);

/**
 * Model usage per workspace and month in micro-units; counted against the month's cap rounded
 * up to whole minor units. Kept apart from `budgets` so usage is recorded from the first call
 * of a month, whether or not that month's budget has been approved yet.
 */
export const aiUsage = pgTable(
  'ai_usage',
  {
    workspaceId: workspaceId(),
    /** YYYY-MM in the workspace timezone. */
    period: text('period').notNull(),
    spendMicros: bigint('spend_micros', { mode: 'number' }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.period] })],
);

export const costReservations = pgTable(
  'cost_reservations',
  {
    id: pk(),
    workspaceId: workspaceId(),
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id, { onDelete: 'cascade' }),
    /** Idempotency key of the work being paid for. */
    taskKey: text('task_key').notNull(),
    purpose: text('purpose').notNull(),
    provider: text('provider'),
    estimateMaxMinor: integer('estimate_max_minor').notNull(),
    /** Null until settled. Kept even when the job failed. */
    actualMinor: integer('actual_minor'),
    status: text('status').$type<'active' | 'settled' | 'released'>().notNull().default('active'),
    quote: jsonb('quote').$type<Record<string, unknown>>().notNull().default({}),
    campaignId: text('campaign_id'),
    creativeId: text('creative_id'),
    presenterId: text('presenter_id'),
    jobId: text('job_id'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    settledAt: ts('settled_at'),
  },
  (t) => [
    uniqueIndex('cost_reservations_task_uq').on(t.workspaceId, t.taskKey),
    index('cost_reservations_budget_idx').on(t.budgetId, t.status),
  ],
);

/** Durable work queue. Claimed with FOR UPDATE SKIP LOCKED; safe across restarts. */
export const jobs = pgTable(
  'jobs',
  {
    id: pk(),
    /** Null for system jobs (e.g. retention sweep, unmatched payment events). */
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    /** Unique task key: enqueueing the same task twice is a no-op. */
    taskKey: text('task_key').notNull(),
    /** marketing work stops on pause; essential work (payments, delivery, refunds) continues. */
    category: text('category').$type<JobCategory>().notNull().default('marketing'),
    workflow: text('workflow').$type<WorkflowName>().notNull().default('system'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status')
      .$type<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'held'>()
      .notNull()
      .default('queued'),
    priority: integer('priority').notNull().default(0),
    runAt: ts('run_at').notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lockedBy: text('locked_by'),
    lockedUntil: ts('locked_until'),
    deadlineAt: ts('deadline_at'),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    result: jsonb('result').$type<Record<string, unknown>>(),
    error: text('error'),
    holdReason: text('hold_reason'),
    costReservationId: text('cost_reservation_id'),
    /** Who is accountable for this action: a user id, or "system". */
    actionOwner: text('action_owner').notNull().default('system'),
    /** Insertion order. Breaks ties between jobs due at the same instant, so the queue is FIFO. */
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    uniqueIndex('jobs_task_key_uq').on(t.taskKey),
    index('jobs_claim_idx').on(t.status, t.runAt, t.priority),
    index('jobs_ws_idx').on(t.workspaceId, t.status),
  ],
);

/** Append-only activity and decision trail. Every step of an order is traceable by order ID. */
export const activityLog = pgTable(
  'activity_log',
  {
    id: pk(),
    workspaceId: workspaceId(),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id'),
    workflow: text('workflow').$type<WorkflowName>().notNull().default('system'),
    /** Dotted verb, e.g. claim.rejected, order.paid, publication.held. */
    action: text('action').notNull(),
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    summary: text('summary').notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    orderId: text('order_id'),
    campaignId: text('campaign_id'),
    productId: text('product_id'),
    /** Insertion order. Keeps a trace readable when several entries share one timestamp. */
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    createdAt: createdAt(),
  },
  (t) => [
    index('activity_ws_time_idx').on(t.workspaceId, t.createdAt),
    index('activity_order_idx').on(t.workspaceId, t.orderId),
    index('activity_subject_idx').on(t.workspaceId, t.subjectType, t.subjectId),
  ],
);

/** Access decisions for private objects, including denials (REQUIREMENTS T2 F6). */
export const accessLog = pgTable(
  'access_log',
  {
    id: pk(),
    /** Workspace of the requester (null for anonymous public requests). */
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id'),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    action: text('action').notNull(),
    decision: text('decision').$type<'allow' | 'deny'>().notNull(),
    reason: text('reason').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('access_log_ws_idx').on(t.workspaceId, t.createdAt), index('access_log_res_idx').on(t.resourceType, t.resourceId)],
);

/** Every model or media provider request: duration, price and version (REQUIREMENTS R3). */
export const aiRequests = pgTable(
  'ai_requests',
  {
    id: pk(),
    workspaceId: workspaceId(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    modelVersion: text('model_version'),
    purpose: text('purpose').notNull(),
    workflow: text('workflow').$type<WorkflowName>().notNull().default('system'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** Estimated price in millionths of the currency unit (micro-dollars). */
    costMicros: integer('cost_micros').notNull().default(0),
    durationMs: integer('duration_ms').notNull(),
    status: text('status').$type<'ok' | 'error' | 'rejected'>().notNull(),
    error: text('error'),
    jobId: text('job_id'),
    createdAt: createdAt(),
  },
  (t) => [index('ai_requests_ws_idx').on(t.workspaceId, t.createdAt)],
);

/** The owner's queue: "What needs attention today?" (REQUIREMENTS §19). */
export const attentionItems = pgTable(
  'attention_items',
  {
    id: pk(),
    workspaceId: workspaceId(),
    kind: text('kind').$type<AttentionKind>().notNull(),
    /** Machine code, e.g. price_mismatch, next_video_test, unassigned_orders, approval_request. */
    code: text('code').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    actionLabel: text('action_label').notNull(),
    actionHref: text('action_href').notNull(),
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    campaignId: text('campaign_id'),
    productId: text('product_id'),
    /** One open item per dedupe key; updating replaces the text. */
    dedupeKey: text('dedupe_key').notNull(),
    status: text('status').$type<'open' | 'resolved' | 'dismissed'>().notNull().default('open'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    resolvedAt: ts('resolved_at'),
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    uniqueIndex('attention_dedupe_uq').on(t.workspaceId, t.dedupeKey),
    index('attention_open_idx').on(t.workspaceId, t.status, t.kind),
  ],
);

/** Decision history: what was decided, why, at what cost, and how to roll it back. */
export const decisions = pgTable(
  'decisions',
  {
    id: pk(),
    workspaceId: workspaceId(),
    scope: text('scope')
      .$type<'campaign' | 'experiment' | 'presenter' | 'budget' | 'weekly_review' | 'offer' | 'automation'>()
      .notNull(),
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    question: text('question').notNull(),
    decision: text('decision').notNull(),
    reason: text('reason').notNull().default(''),
    evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
    costMinor: integer('cost_minor'),
    rollbackRef: text('rollback_ref'),
    /** user id, or "ai" when it is a proposal awaiting the owner. */
    decidedBy: text('decided_by').notNull(),
    proposedBy: text('proposed_by'),
    decidedAt: ts('decided_at').notNull().defaultNow(),
  },
  (t) => [
    index('decisions_ws_idx').on(t.workspaceId, t.scope, t.decidedAt),
    // One weekly-review proposal per workspace and week (subjectId = "2026-W51"): the job is retryable.
    uniqueIndex('decisions_weekly_uq')
      .on(t.workspaceId, t.scope, t.subjectId)
      .where(sql`scope = 'weekly_review'`),
  ],
);

/**
 * One approval belongs to one version (REQUIREMENTS D3). `contentHash` binds the approval to the
 * exact content; any material edit changes the hash and the approval no longer applies.
 */
export const approvals = pgTable(
  'approvals',
  {
    id: pk(),
    workspaceId: workspaceId(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    contentHash: text('content_hash').notNull(),
    /** Human-readable summary of what was bound (text, media, account, link, time, disclosure). */
    binding: jsonb('binding').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status')
      .$type<'requested' | 'approved' | 'rejected' | 'expired' | 'revoked'>()
      .notNull()
      .default('requested'),
    /** Total cost shown to the owner with the request. */
    costMinor: integer('cost_minor'),
    note: text('note'),
    expiredReason: text('expired_reason'),
    requestedBy: text('requested_by').notNull(),
    requestedAt: ts('requested_at').notNull().defaultNow(),
    decidedBy: text('decided_by'),
    decidedAt: ts('decided_at'),
    expiresAt: ts('expires_at'),
  },
  (t) => [
    index('approvals_subject_idx').on(t.workspaceId, t.subjectType, t.subjectId, t.status),
    // One live approval per subject: a request for a new version must expire the previous one.
    uniqueIndex('approvals_live_uq')
      .on(t.workspaceId, t.subjectType, t.subjectId)
      .where(sql`status in ('requested', 'approved')`),
  ],
);

/**
 * A hold stops one specific thing (a draft, a publication, a page, a campaign) with a reason,
 * leaving unrelated work alone (REQUIREMENTS E4, Q4).
 */
export const holds = pgTable(
  'holds',
  {
    id: pk(),
    workspaceId: workspaceId(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    /** price_mismatch, source_changed, rights_revoked, claim_rejected, budget, unclear_publication… */
    reasonCode: text('reason_code').notNull(),
    reason: text('reason').notNull(),
    /** Old and new values, shown to the owner. */
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    causedByType: text('caused_by_type'),
    causedById: text('caused_by_id'),
    status: text('status').$type<'active' | 'released'>().notNull().default('active'),
    createdAt: createdAt(),
    releasedAt: ts('released_at'),
    releasedBy: text('released_by'),
    releaseNote: text('release_note'),
  },
  (t) => [
    index('holds_subject_idx').on(t.workspaceId, t.subjectType, t.subjectId, t.status),
    index('holds_cause_idx').on(t.workspaceId, t.causedByType, t.causedById, t.status),
    // Placing the same hold twice (same subject, reason and cause) is a no-op while it is active.
    uniqueIndex('holds_active_uq')
      .on(
        t.workspaceId,
        t.subjectType,
        t.subjectId,
        t.reasonCode,
        sql`coalesce(${t.causedByType}, '')`,
        sql`coalesce(${t.causedById}, '')`,
      )
      .where(sql`status = 'active'`),
  ],
);

/**
 * Dependency list: which drafts, pages and posts rely on which claim, offer field, source
 * version, rights grant or presenter version. A change holds only its dependents.
 */
export const dependencies = pgTable(
  'dependencies',
  {
    id: pk(),
    workspaceId: workspaceId(),
    dependentType: text('dependent_type').notNull(),
    dependentId: text('dependent_id').notNull(),
    dependsOnType: text('depends_on_type')
      .$type<'claim' | 'offer_field' | 'offer_version' | 'source_version' | 'rights_grant' | 'presenter_version' | 'asset' | 'script_revision'>()
      .notNull(),
    /** For offer_field: the offer version id. */
    dependsOnId: text('depends_on_id').notNull(),
    /** For offer_field: the field name, e.g. "price". Empty otherwise. */
    dependsOnKey: text('depends_on_key').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('dependencies_uq').on(t.workspaceId, t.dependentType, t.dependentId, t.dependsOnType, t.dependsOnId, t.dependsOnKey),
    index('dependencies_reverse_idx').on(t.workspaceId, t.dependsOnType, t.dependsOnId, t.dependsOnKey),
  ],
);

/** Private object storage backed by Postgres (default driver where no bucket is configured). */
export const blobs = pgTable(
  'blobs',
  {
    key: text('key').primaryKey(),
    workspaceId: workspaceId(),
    content: bytea('content').notNull(),
    byteSize: integer('byte_size').notNull(),
    mime: text('mime').notNull(),
    sha256: text('sha256').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('blobs_ws_idx').on(t.workspaceId)],
);

/* ───────────── campaign preview runs (operations: REQUIREMENTS W1, S1–S6) ───────────── */

/** One step of a "Build campaign preview" run, as shown on its progress page. */
export interface PreviewStepRecord {
  key: 'research' | 'plan' | 'creative' | 'distribution' | 'measurement';
  state: 'todo' | 'running' | 'done' | 'held' | 'failed';
  /** One plain sentence: what the step found or produced. */
  summary: string;
  /** Why the step is held or failed, or what the owner should know (price mismatch, missing rights, no budget). */
  reasons: { code: string; message: string; href?: string; blocking: boolean }[];
  /** Small structured output for the page (counts, ids, channel rules, metrics). */
  output: Record<string, unknown>;
  /** Jobs this step queued and waits on. */
  jobIds: string[];
  startedAt: string | null;
  finishedAt: string | null;
}

/**
 * A "Build campaign preview" run: the coordinator moves it through its specialist steps as
 * separate queued jobs. Preview only: a run never publishes, changes a price or starts a render.
 */
export const previewRuns = pgTable(
  'preview_runs',
  {
    id: pk(),
    workspaceId: workspaceId(),
    productId: text('product_id').notNull(),
    offerVersionId: text('offer_version_id'),
    /** Set once the creative step has created the campaign. */
    campaignId: text('campaign_id'),
    /** A presenter version id, `template:<archetype>` or `propose`. */
    presenterChoice: text('presenter_choice').notNull(),
    primaryOutcome: text('primary_outcome').notNull().default('sales'),
    budgetCapMinor: integer('budget_cap_minor'),
    name: text('name'),
    status: text('status').$type<'queued' | 'running' | 'ready' | 'held' | 'failed' | 'cancelled'>().notNull().default('queued'),
    currentStep: text('current_step'),
    steps: jsonb('steps').$type<PreviewStepRecord[]>().notNull().default([]),
    /** The coordinator's plan: priorities, cost ceiling, reason and stop date (W1). */
    plan: jsonb('plan').$type<Record<string, unknown>>(),
    /** Coordinator ticks queued so far; each tick has its own task key. */
    tick: integer('tick').notNull().default(0),
    lastJobId: text('last_job_id'),
    /**
     * Which delivery of the latest tick is working on the run (`<jobId>#<attempt>`). A second
     * delivery of the same attempt finds it taken and ends without acting.
     */
    tickClaim: text('tick_claim'),
    stopReason: text('stop_reason'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('preview_runs_ws_idx').on(t.workspaceId, t.createdAt), index('preview_runs_campaign_idx').on(t.workspaceId, t.campaignId)],
);
