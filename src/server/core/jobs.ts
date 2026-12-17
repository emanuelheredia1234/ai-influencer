import { hostname } from 'node:os';
import { and, asc, desc, eq, inArray, isNull, lt, lte, not, or, sql } from 'drizzle-orm';
import { afterCommit, currentScope, withSystem, withWorkspace, type Tx } from '@/db/client';
import { activityLog, attentionItems, jobs, workspaces } from '@/db/schema';
import type { JobCategory, WorkflowName } from '@/db/types';
import { NotFoundError, ValidationError, errorMessage } from '@/lib/errors';
import { newId, randomToken } from '@/lib/ids';
import { HOUR, MINUTE } from '@/lib/time';
import { DEMO_SEEDED_ACTION, DEMO_SEEDING_ACTION, activityValues, logActivity } from './activity';
import { resolveAttention, upsertAttentionIn } from './attention';
import { releaseCostsOfUnstartedJobs } from './budget';
import { buildCtx, requireRole, systemCtx, type Ctx, type WorkspaceRow } from './context';

export type Job = typeof jobs.$inferSelect;
export type JobStatus = Job['status'];

/** Job types of ARCHITECTURE §10 with their category and workflow. */
export const JOB_TYPES = {
  'campaign.build_preview': { category: 'marketing', workflow: 'coordinator' },
  'source.import': { category: 'marketing', workflow: 'product_research' },
  'source.refresh': { category: 'marketing', workflow: 'product_research' },
  'offer.extract': { category: 'marketing', workflow: 'product_research' },
  'creative.draft': { category: 'marketing', workflow: 'creative' },
  'render.run': { category: 'marketing', workflow: 'creative' },
  // One external presenter generation (identity still, Soul ID, talking clip): submit, poll, collect.
  'presenter_gen.run': { category: 'marketing', workflow: 'creative' },
  // Weekly: Higgsfield's usage analytics against the quoted settlements. A free read, so cost
  // oversight keeps running through a pause; it never settles or spends anything.
  'presenter_gen.reconcile': { category: 'essential', workflow: 'creative' },
  'export.build': { category: 'marketing', workflow: 'creative' },
  'quality.check': { category: 'marketing', workflow: 'quality' },
  'publication.release': { category: 'marketing', workflow: 'distribution' },
  'publication.poll': { category: 'marketing', workflow: 'distribution' },
  'publication.reconcile': { category: 'marketing', workflow: 'distribution' },
  'metrics.import': { category: 'marketing', workflow: 'distribution' },
  // Essential on purpose: it is what cancels a scheduled post when marketing is paused (W3).
  'publication.guard': { category: 'essential', workflow: 'distribution' },
  'experiment.evaluate': { category: 'marketing', workflow: 'measurement' },
  'review.weekly': { category: 'marketing', workflow: 'measurement' },
  'payment.process_event': { category: 'essential', workflow: 'commerce' },
  'order.reconcile': { category: 'essential', workflow: 'commerce' },
  'delivery.send': { category: 'essential', workflow: 'commerce' },
  'feed.import': { category: 'essential', workflow: 'commerce' },
  'retention.sweep': { category: 'essential', workflow: 'system' },
  'feed.watch': { category: 'essential', workflow: 'system' },
} as const satisfies Record<string, { category: JobCategory; workflow: WorkflowName }>;

export type KnownJobType = keyof typeof JOB_TYPES;

export type JobOutcome =
  | { status: 'succeeded'; result?: Record<string, unknown> }
  /** Try again later. Counts as an attempt; when attempts run out the job fails for good. */
  | { status: 'retry'; error: string; delayMs?: number }
  /** Parked until a person acts (budget hold, missing approval). Not a failure. */
  | { status: 'held'; reason: string }
  /** Stop now and tell the owner. No further attempts. */
  | { status: 'failed'; error: string };

interface JobRunBase {
  /** Aborts when cancellation is requested, the lease is lost or the deadline passes. */
  signal: AbortSignal;
  /**
   * True once the job should stop (same moment the signal aborts). Synchronous on purpose, so
   * it cannot be misread as always true. It reflects the last heartbeat; call `heartbeat()`
   * first when a step needs the answer as of now.
   */
  isCancelRequested(): boolean;
  /**
   * Extends the lease and picks up a cancellation request. Also done automatically every few
   * seconds while the handler runs, so calling it is only needed for an up-to-the-moment check.
   */
  heartbeat(): Promise<void>;
}

export interface JobRun extends JobRunBase {
  /** System context of the job's workspace; `ctx.actor.id` is the job's action owner. */
  ctx: Ctx;
}

export interface SystemJobRun extends JobRunBase {
  now(): Date;
}

export type JobHandler = (job: Job, run: JobRun) => Promise<JobOutcome>;
export type SystemJobHandler = (job: Job, run: SystemJobRun) => Promise<JobOutcome>;

type Registered = { scope: 'workspace'; handler: JobHandler } | { scope: 'system'; handler: SystemJobHandler };

interface WorkerState {
  id: string;
  stopping: boolean;
  active: Set<Promise<void>>;
  wake: () => void;
  done: Promise<void>;
}

interface QueueGlobals {
  handlers: Map<string, Registered>;
  endedHooks?: Map<string, JobEndedHook>;
  worker: WorkerState | null;
}

/**
 * Told when a job of its type ends as `failed` or `cancelled` without its handler finishing the
 * work: cancelled before it started (a person, or a pause), its worker died (lease reclaimed),
 * or its attempts ran out. Runs after the queue's change has committed, in a system context of
 * the job's workspace. It must be idempotent: it may also run after a handler that already
 * cleaned up returned `failed`.
 */
export type JobEndedHook = (ctx: Ctx, job: Job) => Promise<void>;

// On globalThis so a Next dev reload re-registers into the same registry and never starts a
// second worker loop.
const globalRef = globalThis as unknown as { __studioJobs?: QueueGlobals };
function queue(): QueueGlobals {
  return (globalRef.__studioJobs ??= { handlers: new Map(), worker: null });
}

export const DEFAULT_LEASE_MS = 2 * MINUTE;
export const DEFAULT_HEARTBEAT_MS = 5_000;
const SUBJECT_KEY = '$subject';

/** Handler for jobs that belong to a workspace. Registering a type again replaces its handler. */
export function registerJobHandler(type: KnownJobType | (string & {}), handler: JobHandler): void {
  queue().handlers.set(type, { scope: 'workspace', handler });
}

/** Handler for jobs without a workspace (retention sweep, unmatched provider events). */
export function registerSystemJobHandler(type: KnownJobType | (string & {}), handler: SystemJobHandler): void {
  queue().handlers.set(type, { scope: 'system', handler });
}

/** Register the domain's clean-up for jobs of `type` that end without finishing (see JobEndedHook). */
export function registerJobEndedHook(type: KnownJobType | (string & {}), hook: JobEndedHook): void {
  (queue().endedHooks ??= new Map()).set(type, hook);
}

/** Schedule the ended-hook of a job that just became failed or cancelled, for after commit. */
async function notifyEnded(job: Job, now: Date): Promise<void> {
  if (!job.workspaceId || (job.status !== 'failed' && job.status !== 'cancelled')) return;
  const hook = queue().endedHooks?.get(job.type);
  if (!hook) return;
  const workspaceId = job.workspaceId;
  await afterCommit(async () => {
    try {
      await hook(await systemCtx(workspaceId, { now: () => now }), job);
    } catch (error) {
      console.error(`[jobs] clean-up after ${job.type} (${job.id}) ended failed:`, errorMessage(error));
    }
  });
}

export function registeredJobTypes(): string[] {
  return [...queue().handlers.keys()].sort();
}

/** Seconds-to-an-hour exponential backoff: 30 s, 1 min, 2 min, … capped at one hour. */
export function retryDelayMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), HOUR);
}

/* ───────────── enqueue ───────────── */

export interface EnqueueInput {
  type: KnownJobType | (string & {});
  /**
   * Idempotency key of the task, e.g. `render:<renderId>`. Unique within the workspace:
   * enqueueing the same key again returns the job that already exists, whatever its state.
   */
  taskKey: string;
  /**
   * Only for types that are not in JOB_TYPES, where the category is required. A listed type
   * always gets the category and workflow of its entry, whatever is passed here: whether work
   * stops on pause is decided by the table, not by whoever queues it (REQUIREMENTS W3).
   */
  category?: JobCategory;
  workflow?: WorkflowName;
  payload?: Record<string, unknown>;
  runAt?: Date;
  /** Higher runs first. Default 0. */
  priority?: number;
  /** Default 3. */
  maxAttempts?: number;
  /** After this moment the job is not started or retried any more. */
  deadlineAt?: Date | null;
  /** What the job works on. A final failure raises one attention item per type and subject. */
  subject?: { type: string; id: string };
  costReservationId?: string | null;
}

/** Stored task keys are namespaced so two workspaces can never collide on one key. */
function storedTaskKey(workspaceId: string | null, taskKey: string): string {
  return `${workspaceId ?? 'system'}:${taskKey}`;
}

/** The task key a job was queued with (the stored `job.taskKey` carries the workspace prefix). */
export function taskKeyOf(job: Pick<Job, 'workspaceId' | 'taskKey'>): string {
  const prefix = `${job.workspaceId ?? 'system'}:`;
  return job.taskKey.startsWith(prefix) ? job.taskKey.slice(prefix.length) : job.taskKey;
}

/**
 * Add a job to the durable queue. With a `ctx` the job belongs to that workspace and is
 * written in the caller's open transaction, so it exists exactly when the change that needs
 * it does. With `null` it is a system job. Idempotent on `taskKey`.
 */
export async function enqueueJob(
  ctx: Ctx | null,
  input: EnqueueInput,
  opts: { now?: Date } = {},
): Promise<{ job: Job; created: boolean }> {
  if (!input.type) throw new ValidationError('A job needs a type.');
  if (!input.taskKey) throw new ValidationError('A job needs a task key.');
  const known = Object.hasOwn(JOB_TYPES, input.type) ? JOB_TYPES[input.type as KnownJobType] : null;
  const category = known ? known.category : input.category;
  if (!category)
    throw new ValidationError(`Job type "${input.type}" is not registered; say whether it is marketing or essential.`);
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new ValidationError('A job needs at least one attempt.');

  // The queue's own clock: the context's when there is one, otherwise injectable wall time.
  const now = ctx ? ctx.now() : (opts.now ?? new Date());
  const workspaceId = ctx?.workspaceId ?? null;
  const values: typeof jobs.$inferInsert = {
    id: newId('job'),
    workspaceId,
    type: input.type,
    taskKey: storedTaskKey(workspaceId, input.taskKey),
    category,
    workflow: known ? known.workflow : (input.workflow ?? 'system'),
    payload: { ...(input.payload ?? {}), ...(input.subject ? { [SUBJECT_KEY]: input.subject } : {}) },
    status: 'queued',
    priority: input.priority ?? 0,
    runAt: input.runAt ?? now,
    maxAttempts,
    deadlineAt: input.deadlineAt ?? null,
    costReservationId: input.costReservationId ?? null,
    actionOwner: ctx?.actor.id ?? 'system',
    createdAt: now,
  };

  const insertOrFind = async (tx: Tx) => {
    const [inserted] = await tx.insert(jobs).values(values).onConflictDoNothing({ target: jobs.taskKey }).returning();
    if (inserted) return { job: inserted, created: true };
    const [existing] = await tx.select().from(jobs).where(eq(jobs.taskKey, values.taskKey)).limit(1);
    if (!existing) throw new Error(`Job ${values.taskKey} disappeared while it was being queued.`);
    return { job: existing, created: false };
  };
  const queued = await (ctx ? ctx.db(insertOrFind) : withSystem(insertOrFind));
  // Tell this process's worker once the job is visible, so an idle worker need not poll often.
  if (queued.created) await afterCommit(() => wakeWorker());
  return queued;
}

/** Make the in-process worker look at the queue now (no-op when it is not running). */
export function wakeWorker(): void {
  queue().worker?.wake();
}

/** When the earliest queued job of the given types becomes due, or null when none is queued. */
async function nextDueAt(types: string[]): Promise<Date | null> {
  if (types.length === 0) return null;
  return withSystem(async (tx) => {
    const [row] = await tx
      .select({ runAt: sql<Date | string | null>`min(${jobs.runAt})` })
      .from(jobs)
      .where(and(eq(jobs.status, 'queued'), inArray(jobs.type, types)));
    return row?.runAt ? new Date(row.runAt) : null;
  });
}

/* ───────────── running ───────────── */

interface Runtime {
  workerId: string;
  /** Domain time: when jobs are due, deadlines, and the handlers' `ctx.now()`. Never leases. */
  clock: () => Date;
  leaseMs: number;
  heartbeatMs: number;
  types?: string[];
  workspaceId?: string;
}

function newWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomToken(6)}`;
}

function eligibleTypes(rt: Runtime): string[] {
  const registered = registeredJobTypes();
  return rt.types ? registered.filter((t) => rt.types!.includes(t)) : registered;
}

/*
 * A lease says "a live process is working on this". That is a fact about real time shared by
 * every process, so leases are written and compared in the database's clock, never in an
 * injected one: a drain running on a test clock or the demo seed's clock must not be able to
 * declare another worker's live job abandoned.
 */
const DB_NOW = sql`clock_timestamp()`;

function leaseEnd(rt: Runtime) {
  return sql<Date>`clock_timestamp() + ${rt.leaseMs}::float8 * interval '1 millisecond'`;
}

/**
 * A run not limited to one workspace (`npm run worker`, the web process's worker) passes over
 * the jobs of a sample workspace whose seed has started and not finished: they are dated in
 * the sample's past and must run on the seed's own clock, by the seed's own drain (scoped to
 * that workspace).
 */
function notAnUnfinishedSample(rt: Runtime) {
  if (rt.workspaceId) return [];
  const marked = (action: string) =>
    sql`exists (select 1 from ${activityLog} where ${activityLog.workspaceId} = ${jobs.workspaceId} and ${activityLog.action} = ${action})`;
  return [or(isNull(workspaces.id), not(workspaces.isDemo), not(marked(DEMO_SEEDING_ACTION)), marked(DEMO_SEEDED_ACTION))!];
}

/** The types and workspace this run is limited to; it neither claims nor reclaims anything else. */
function inScopeOf(rt: Runtime, types: string[] | undefined) {
  return [...(types ? [inArray(jobs.type, types)] : []), ...(rt.workspaceId ? [eq(jobs.workspaceId, rt.workspaceId)] : [])];
}

/**
 * Jobs whose worker stopped extending the lease are taken back: queued again while attempts
 * remain, otherwise failed. Returns how many were recovered.
 */
async function reclaimExpiredLeases(rt: Runtime): Promise<number> {
  const now = rt.clock();
  return withSystem(async (tx) => {
    const expired = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, 'running'),
          // A running job without a lease has no worker either.
          or(isNull(jobs.lockedUntil), lt(jobs.lockedUntil, DB_NOW)),
          ...inScopeOf(rt, rt.types),
        ),
      )
      .orderBy(asc(jobs.seq))
      .limit(50)
      .for('update', { skipLocked: true });

    for (const job of expired) {
      const lost = 'The worker stopped responding before the job finished.';
      if (job.cancelRequested) {
        await closeJob(tx, job, now, { status: 'cancelled', error: 'Cancelled.', finishedAt: now });
      } else if (job.attempts >= job.maxAttempts) {
        await failJob(tx, job, now, lost);
      } else {
        await closeJob(tx, job, now, { status: 'queued', error: lost, runAt: now });
      }
    }
    return expired.length;
  });
}

interface Claimed {
  job: Job;
  workspace: WorkspaceRow | null;
  /**
   * Fencing token of this one claim, stored in `locked_by`. Only the execution that holds it
   * may extend the lease or record an outcome; a worker id would not do, because one worker
   * can claim the same job again while an earlier execution of it is still alive.
   */
  lease: string;
  claimedAt: Date;
}

/**
 * Take the next due job: highest priority, then earliest due, then first queued. Marketing
 * jobs of a paused workspace are passed over; essential jobs always run (REQUIREMENTS W3).
 * `FOR UPDATE SKIP LOCKED` lets several workers claim without ever sharing a job.
 */
async function claimNext(rt: Runtime): Promise<Claimed | null> {
  const types = eligibleTypes(rt);
  if (types.length === 0) return null;
  const now = rt.clock();

  return withSystem(async (tx) => {
    const [candidate] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .leftJoin(workspaces, eq(workspaces.id, jobs.workspaceId))
      .where(
        and(
          eq(jobs.status, 'queued'),
          lte(jobs.runAt, now),
          or(eq(jobs.category, 'essential'), isNull(workspaces.pausedAt)),
          ...notAnUnfinishedSample(rt),
          ...inScopeOf(rt, types),
        ),
      )
      .orderBy(desc(jobs.priority), asc(jobs.runAt), asc(jobs.seq))
      .limit(1)
      .for('update', { of: jobs, skipLocked: true });
    if (!candidate) return null;

    const lease = `${rt.workerId}#${randomToken(8)}`;
    const nowSql = sql`${now.toISOString()}::timestamptz`;
    const [job] = await tx
      .update(jobs)
      .set({
        status: 'running',
        attempts: sql`${jobs.attempts} + 1`,
        lockedBy: lease,
        lockedUntil: leaseEnd(rt),
        // `startedAt` means a handler was started. A job already past its deadline is claimed
        // only to be closed, and stays "never started" (so what was reserved for it is freed).
        startedAt: sql`case when ${jobs.deadlineAt} < ${nowSql} then ${jobs.startedAt} else ${nowSql} end`,
        finishedAt: null,
      })
      .where(eq(jobs.id, candidate.id))
      .returning();
    if (!job) return null;

    let workspace: WorkspaceRow | null = null;
    if (job.workspaceId) {
      [workspace = null] = await tx.select().from(workspaces).where(eq(workspaces.id, job.workspaceId)).limit(1);
    }
    return { job, workspace, lease, claimedAt: now };
  });
}

/**
 * Write a job's next state and drop its lease. A job that ends without ever having started
 * gets what was reserved for it released here, because no handler will.
 */
async function closeJob(tx: Tx, job: Job, now: Date, patch: Partial<typeof jobs.$inferInsert>): Promise<Job> {
  const [row] = await tx
    .update(jobs)
    .set({ lockedBy: null, lockedUntil: null, ...patch })
    .where(eq(jobs.id, job.id))
    .returning();
  const next = row ?? job;
  if (job.workspaceId && (next.status === 'held' || next.status === 'cancelled')) {
    await tx.insert(activityLog).values(
      activityValues(queueActor(job, now), {
        workflow: job.workflow,
        action: `job.${next.status}`,
        subjectType: 'job',
        subjectId: job.id,
        summary:
          next.status === 'held'
            ? `${describeType(job.type)} is on hold: ${next.holdReason ?? 'waiting for a person'}`
            : `${describeType(job.type)} was cancelled.`,
        detail: { type: job.type, taskKey: taskKeyOf(job), attempts: next.attempts },
        ...payloadRefs(job),
      }),
    );
  }
  if (job.workspaceId && endedUnstarted(next)) {
    await releaseCostsOfUnstartedJobs(tx, queueActor(job, now), [next], 'The job ended before it started.');
  }
  if (job.status !== next.status) await notifyEnded(next, now);
  return next;
}

function endedUnstarted(job: Pick<Job, 'status' | 'startedAt'>): boolean {
  return job.startedAt === null && (job.status === 'cancelled' || job.status === 'failed');
}

/**
 * Final failure: the job stops, the trail records it and the owner's queue gets one HELD item
 * per job type and subject, so repeated failures always reach a person (REQUIREMENTS W2.4).
 */
async function failJob(tx: Tx, job: Job, now: Date, error: string): Promise<Job> {
  const failed = await closeJob(tx, job, now, { status: 'failed', error, finishedAt: now });
  if (!job.workspaceId) {
    console.error(`[jobs] system job ${job.type} (${job.id}) failed: ${error}`);
    return failed;
  }
  const subject = subjectOf(job);
  const refs = payloadRefs(job);
  await tx.insert(activityLog).values(
    activityValues(queueActor(job, now), {
      workflow: job.workflow,
      action: 'job.failed',
      subjectType: subject?.type ?? 'job',
      subjectId: subject?.id ?? job.id,
      summary: `${describeType(job.type)} failed after ${failed.attempts} ${failed.attempts === 1 ? 'attempt' : 'attempts'}: ${error}`,
      detail: { jobId: job.id, type: job.type, taskKey: taskKeyOf(job), attempts: failed.attempts, error },
      ...refs,
    }),
  );
  await upsertAttentionIn(
    tx,
    { workspaceId: job.workspaceId, now },
    {
      kind: 'held',
      code: 'job_failed',
      title: `${describeType(job.type)} failed`,
      body:
        `It stopped after ${failed.attempts} ${failed.attempts === 1 ? 'attempt' : 'attempts'}: ${asSentence(error)} ` +
        'Nothing more will run for it until someone retries it.',
      actionLabel: 'Review activity',
      actionHref: `/app/activity?job=${job.id}`,
      dedupeKey: failureAttentionKey(job),
      subjectType: subject?.type ?? 'job',
      subjectId: subject?.id ?? job.id,
      ...refs,
    },
  );
  return failed;
}

function failureAttentionKey(job: Job): string {
  const subject = subjectOf(job);
  return `job_failed:${job.type}:${subject ? `${subject.type}:${subject.id}` : taskKeyOf(job)}`;
}

function subjectOf(job: Job): { type: string; id: string } | null {
  const value = job.payload[SUBJECT_KEY] as { type?: unknown; id?: unknown } | undefined;
  return value && typeof value.type === 'string' && typeof value.id === 'string' ? { type: value.type, id: value.id } : null;
}

function payloadRefs(job: Job): { campaignId?: string; productId?: string; orderId?: string } {
  const pick = (key: string) => (typeof job.payload[key] === 'string' ? (job.payload[key] as string) : undefined);
  return { campaignId: pick('campaignId'), productId: pick('productId'), orderId: pick('orderId') };
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** `render.run` → `Render run`. */
function describeType(type: string): string {
  const words = type.replace(/[._]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function queueActor(job: Job, now: Date): Pick<Ctx, 'workspaceId' | 'actor' | 'now'> {
  return {
    workspaceId: job.workspaceId!,
    actor: { type: 'system', id: job.actionOwner, role: null, name: 'Studio' },
    now: () => now,
  };
}

class JobAbort extends Error {
  constructor(readonly why: 'cancelled' | 'lease_lost' | 'deadline') {
    super(
      why === 'cancelled'
        ? 'Cancellation was requested.'
        : why === 'deadline'
          ? 'The job deadline passed.'
          : 'The job lease was lost.',
    );
    this.name = 'AbortError';
  }
}

/** Run one claimed job to an outcome and record it. Never throws for handler errors. */
async function executeJob(claimed: Claimed, rt: Runtime): Promise<void> {
  const { job, workspace, lease } = claimed;
  const registered = queue().handlers.get(job.type);
  const controller = new AbortController();

  // Extend the lease and pick up a cancellation request in one statement. Inside the job's own
  // open workspace scope the update joins that transaction; a second one would nest scopes.
  const touch = async (): Promise<void> => {
    const scope = currentScope();
    const inOwnScope = scope?.kind === 'workspace' && scope.workspaceId === job.workspaceId;
    const update = (tx: Tx) =>
      tx
        .update(jobs)
        .set({ lockedUntil: leaseEnd(rt) })
        .where(and(eq(jobs.id, job.id), eq(jobs.lockedBy, lease), eq(jobs.status, 'running')))
        .returning({ cancelRequested: jobs.cancelRequested });
    const [row] = inOwnScope ? await withWorkspace(job.workspaceId!, update) : await withSystem(update);
    if (!row) controller.abort(new JobAbort('lease_lost'));
    else if (row.cancelRequested) controller.abort(new JobAbort('cancelled'));
    else if (job.deadlineAt && rt.clock().getTime() > job.deadlineAt.getTime()) controller.abort(new JobAbort('deadline'));
  };

  let beating: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    beating = beating.then(touch).catch((error) => console.error(`[jobs] heartbeat for ${job.id} failed:`, errorMessage(error)));
  }, rt.heartbeatMs);

  const base: JobRunBase = {
    signal: controller.signal,
    isCancelRequested: () => controller.signal.aborted,
    heartbeat: touch,
  };

  let outcome: JobOutcome;
  try {
    // The same comparison the claim made when it left `startedAt` alone.
    if (job.deadlineAt && claimed.claimedAt.getTime() > job.deadlineAt.getTime()) {
      outcome = { status: 'failed', error: 'Its deadline passed before it could start.' };
    } else if (!registered) {
      outcome = { status: 'retry', error: `No handler is registered for "${job.type}".` };
    } else if (registered.scope === 'system') {
      outcome = await registered.handler(job, { ...base, now: rt.clock });
    } else if (!workspace) {
      outcome = { status: 'failed', error: 'This job type needs a workspace and the job has none.' };
    } else {
      const ctx = buildCtx(workspace, { type: 'system', id: job.actionOwner, role: null, name: 'Studio' }, { now: rt.clock });
      outcome = await registered.handler(job, { ...base, ctx });
    }
    if (!outcome || typeof outcome.status !== 'string') {
      outcome = { status: 'failed', error: 'The handler returned no outcome.' };
    }
  } catch (error) {
    // A handler that throws gets another attempt until attempts run out.
    outcome = { status: 'retry', error: errorMessage(error) };
  } finally {
    clearInterval(timer);
    await beating;
  }

  try {
    await recordOutcome(job, lease, outcome, rt);
  } catch (error) {
    // The lease will expire and the job will be reclaimed; never take the worker down.
    console.error(`[jobs] could not record the outcome of ${job.id}:`, errorMessage(error));
  }
}

async function recordOutcome(job: Job, lease: string, outcome: JobOutcome, rt: Runtime): Promise<void> {
  const now = rt.clock();
  await withSystem(async (tx) => {
    // Only the execution that still holds this claim may write the result.
    const [current] = await tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, job.id), eq(jobs.lockedBy, lease), eq(jobs.status, 'running')))
      .limit(1)
      .for('update');
    if (!current) return;

    if (outcome.status === 'succeeded') {
      await closeJob(tx, current, now, { status: 'succeeded', result: outcome.result ?? {}, error: null, finishedAt: now });
      if (current.workspaceId) {
        // Work that now succeeds no longer needs the owner.
        await tx
          .update(attentionItems)
          .set({ status: 'resolved', resolvedAt: now, resolvedBy: 'system', updatedAt: now })
          .where(
            and(
              eq(attentionItems.workspaceId, current.workspaceId),
              eq(attentionItems.dedupeKey, failureAttentionKey(current)),
              eq(attentionItems.status, 'open'),
            ),
          );
      }
      return;
    }
    if (current.cancelRequested) {
      await closeJob(tx, current, now, { status: 'cancelled', error: 'Cancelled while running.', finishedAt: now });
      return;
    }
    if (outcome.status === 'held') {
      await closeJob(tx, current, now, { status: 'held', holdReason: outcome.reason, error: null });
      return;
    }
    if (outcome.status === 'failed') {
      await failJob(tx, current, now, outcome.error);
      return;
    }

    if (current.attempts >= current.maxAttempts) {
      await failJob(tx, current, now, outcome.error);
      return;
    }
    const runAt = new Date(now.getTime() + Math.max(0, outcome.delayMs ?? retryDelayMs(current.attempts)));
    if (current.deadlineAt && runAt.getTime() > current.deadlineAt.getTime()) {
      await failJob(tx, current, now, `${outcome.error} (no time left before its deadline to try again)`);
      return;
    }
    await closeJob(tx, current, now, { status: 'queued', error: outcome.error, runAt });
  });
}

export interface RunOptions {
  /** Stop after this many jobs. Default 100. */
  max?: number;
  /** Only these job types (still limited to types with a registered handler). */
  types?: string[];
  workspaceId?: string;
  /**
   * Clock for what is due, deadlines and the handlers' `ctx.now()`. Default: wall time.
   * Leases never use it: they run on the database's clock (see `leaseEnd`).
   */
  now?: Date | (() => Date);
  /** How long a claim lasts without a heartbeat, in real time. Default two minutes. */
  leaseMs?: number;
  heartbeatMs?: number;
}

function runtimeOf(opts: RunOptions, workerId: string): Runtime {
  const fixed = opts.now;
  // The queue is the one place that reads wall time directly when no clock is injected.
  const clock = typeof fixed === 'function' ? fixed : fixed ? () => fixed : () => new Date();
  return {
    workerId,
    clock,
    leaseMs: opts.leaseMs ?? DEFAULT_LEASE_MS,
    heartbeatMs: opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    types: opts.types,
    workspaceId: opts.workspaceId,
  };
}

/**
 * Run due jobs one after another until none is left (tests, the seed, a cron tick). Jobs a
 * handler queues along the way are run too. Returns how many jobs ran. Pass the test clock as
 * `now`, or jobs due in the test's time are not due yet in wall time. With `workspaceId` or
 * `types` the run is confined to them: it neither claims nor takes back anything else.
 */
export async function runPendingJobs(opts: RunOptions = {}): Promise<number> {
  if (currentScope()) throw new Error('runPendingJobs must be called outside any database scope.');
  const rt = runtimeOf(opts, newWorkerId());
  const max = opts.max ?? 100;
  let ran = 0;
  await reclaimExpiredLeases(rt);
  while (ran < max) {
    const claimed = await claimNext(rt);
    if (!claimed) break;
    await executeJob(claimed, rt);
    ran++;
  }
  return ran;
}

export interface WorkerOptions {
  /** Jobs run at once. Default 2. */
  concurrency?: number;
  /** Shortest wait between looks at the queue. Default 1 s. */
  pollMs?: number;
  /**
   * Longest wait while nothing is queued or due. Default 10 min. New jobs queued in this
   * process wake the worker at once, so a long idle wait costs nothing and lets a hosted
   * database that suspends when unused stay asleep. Use a short value when another process
   * queues jobs for this worker.
   */
  maxIdleMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  types?: string[];
}

/**
 * Start the in-process worker loop. Safe to call more than once: a process runs one loop.
 * Returns false when it was already running.
 */
export function startWorker(opts: WorkerOptions = {}): boolean {
  const q = queue();
  if (q.worker) return false;
  const concurrency = Math.max(1, Math.trunc(opts.concurrency ?? 2));
  const pollMs = Math.max(10, opts.pollMs ?? 1000);
  const maxIdleMs = Math.max(pollMs, opts.maxIdleMs ?? Number(process.env.WORKER_MAX_IDLE_MS ?? 10 * MINUTE));
  const rt = runtimeOf(opts, newWorkerId());

  let wakeUp: (() => void) | null = null;
  const state: WorkerState = {
    id: rt.workerId,
    stopping: false,
    active: new Set(),
    wake: () => wakeUp?.(),
    done: Promise.resolve(),
  };
  const idle = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(finish, ms);
      function finish() {
        clearTimeout(timer);
        wakeUp = null;
        resolve();
      }
      wakeUp = finish;
    });

  const loop = async () => {
    let lastReclaim = 0;
    while (!state.stopping) {
      let claimedAny = false;
      try {
        if (Date.now() - lastReclaim >= Math.min(rt.leaseMs, 30_000)) {
          lastReclaim = Date.now();
          await reclaimExpiredLeases(rt);
        }
        while (!state.stopping && state.active.size < concurrency) {
          const claimed = await claimNext(rt);
          if (!claimed) break;
          claimedAny = true;
          const running: Promise<void> = executeJob(claimed, rt)
            .catch((error) => console.error('[jobs] job run crashed:', errorMessage(error)))
            .finally(() => {
              state.active.delete(running);
              state.wake();
            });
          state.active.add(running);
        }
      } catch (error) {
        console.error('[jobs] worker loop error:', errorMessage(error));
      }
      // Look again at once after claiming with a slot still free; otherwise wait for the poll
      // interval or for a running job to finish, whichever comes first.
      if (!state.stopping && !(claimedAny && state.active.size < concurrency)) {
        let wait = pollMs;
        if (!claimedAny && state.active.size === 0) {
          // Nothing to do: sleep until the next queued job is due (or a new one wakes us).
          try {
            const due = await nextDueAt(eligibleTypes(rt));
            wait = due ? Math.min(Math.max(due.getTime() - rt.clock().getTime(), pollMs), maxIdleMs) : maxIdleMs;
          } catch {
            wait = Math.min(30_000, maxIdleMs);
          }
        }
        await idle(wait);
      }
    }
    await Promise.allSettled([...state.active]);
  };

  q.worker = state;
  state.done = loop().finally(() => {
    if (queue().worker === state) queue().worker = null;
  });
  return true;
}

/** Stop claiming and wait for the jobs that are running to finish. */
export async function stopWorker(): Promise<void> {
  const worker = queue().worker;
  if (!worker) return;
  worker.stopping = true;
  worker.wake();
  await worker.done;
}

export function isWorkerRunning(): boolean {
  return queue().worker !== null;
}

/* ───────────── control ───────────── */

export type CancelOutcome = 'cancelled' | 'cancel_requested' | 'already_finished';

/**
 * Cancel one job. A queued or held job is cancelled at once; a running job is asked to stop
 * and ends as `cancelled` when its handler returns without having succeeded. Money reserved
 * for a job that never started is released with it; a job that did start still owes its bill.
 */
export async function cancelJob(
  ctx: Ctx,
  jobId: string,
  reason = 'Cancelled by a person.',
): Promise<{ job: Job; outcome: CancelOutcome }> {
  requireRole(ctx, 'editor');
  const now = ctx.now();
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const waiting = sql`${jobs.status} in ('queued', 'held')`;
  const mine = and(eq(jobs.id, jobId), eq(jobs.workspaceId, ctx.workspaceId));

  return ctx.db(async (tx) => {
    // One statement decides on the row as it is at that moment, so a job that is claimed just
    // before this runs is asked to stop instead of being missed.
    const [changed] = await tx
      .update(jobs)
      .set({
        status: sql`case when ${waiting} then 'cancelled' else ${jobs.status} end`,
        finishedAt: sql`case when ${waiting} then ${nowSql} else ${jobs.finishedAt} end`,
        error: sql`case when ${waiting} then ${reason} else ${jobs.error} end`,
        cancelRequested: true,
      })
      .where(and(mine, inArray(jobs.status, ['queued', 'held', 'running'])))
      .returning();

    if (!changed) {
      const [existing] = await tx.select().from(jobs).where(mine).limit(1);
      if (!existing) throw new NotFoundError('Job');
      return { job: existing, outcome: 'already_finished' as const };
    }
    const outcome: CancelOutcome = changed.status === 'cancelled' ? 'cancelled' : 'cancel_requested';
    // Its handler will never run, so nothing else gives back what was reserved for it.
    if (endedUnstarted(changed)) await releaseCostsOfUnstartedJobs(tx, ctx, [changed], `Job cancelled: ${reason}`);
    await notifyEnded(changed, now);
    await logActivity(ctx, {
      workflow: changed.workflow,
      action: outcome === 'cancelled' ? 'job.cancelled' : 'job.cancel_requested',
      subjectType: 'job',
      subjectId: changed.id,
      summary: `${describeType(changed.type)} ${outcome === 'cancelled' ? 'was cancelled' : 'was asked to stop'}: ${reason}`,
      detail: { type: changed.type, taskKey: taskKeyOf(changed), reason },
      ...payloadRefs(changed),
    });
    return { job: changed, outcome };
  });
}

/**
 * Pause control (REQUIREMENTS W3): cancel queued marketing jobs and ask running ones to stop.
 * Essential jobs (payments, delivery, refunds) are not touched. Owner only. As in `cancelJob`,
 * what was reserved for jobs that never started is released.
 */
export async function cancelMarketingJobs(ctx: Ctx, reason: string): Promise<{ cancelled: number; cancelRequested: number }> {
  requireRole(ctx, 'owner');
  const now = ctx.now();
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const queued = sql`${jobs.status} = 'queued'`;

  return ctx.db(async (tx) => {
    const changed = await tx
      .update(jobs)
      .set({
        status: sql`case when ${queued} then 'cancelled' else ${jobs.status} end`,
        finishedAt: sql`case when ${queued} then ${nowSql} else ${jobs.finishedAt} end`,
        error: sql`case when ${queued} then ${`Cancelled: ${reason}`} else ${jobs.error} end`,
        cancelRequested: true,
      })
      .where(
        and(eq(jobs.workspaceId, ctx.workspaceId), eq(jobs.category, 'marketing'), inArray(jobs.status, ['queued', 'running'])),
      )
      .returning();

    const cancelled = changed.filter((j) => j.status === 'cancelled').length;
    const cancelRequested = changed.length - cancelled;
    await releaseCostsOfUnstartedJobs(tx, ctx, changed.filter(endedUnstarted), `Job cancelled: ${reason}`);
    for (const job of changed) await notifyEnded(job, now);
    if (changed.length > 0) {
      await logActivity(ctx, {
        workflow: 'coordinator',
        action: 'job.marketing_cancelled',
        summary:
          `Cancelled ${cancelled} queued marketing ${cancelled === 1 ? 'job' : 'jobs'} ` +
          `and asked ${cancelRequested} running to stop: ${reason}`,
        detail: { cancelled, cancelRequested, reason },
      });
    }
    return { cancelled, cancelRequested };
  });
}

/**
 * Put a failed, held or cancelled job back in the queue with a fresh set of attempts. This is
 * how a person restarts work after a final failure.
 */
export async function retryJob(ctx: Ctx, jobId: string): Promise<Job> {
  requireRole(ctx, 'editor');
  const now = ctx.now();
  const mine = and(eq(jobs.id, jobId), eq(jobs.workspaceId, ctx.workspaceId));
  return ctx.db(async (tx) => {
    const [requeued] = await tx
      .update(jobs)
      .set({
        status: 'queued',
        attempts: 0,
        runAt: now,
        error: null,
        holdReason: null,
        cancelRequested: false,
        lockedBy: null,
        lockedUntil: null,
        finishedAt: null,
      })
      .where(and(mine, inArray(jobs.status, ['failed', 'held', 'cancelled'])))
      .returning();
    if (!requeued) {
      const [existing] = await tx.select().from(jobs).where(mine).limit(1);
      if (!existing) throw new NotFoundError('Job');
      return existing;
    }
    await resolveAttention(ctx, failureAttentionKey(requeued));
    await logActivity(ctx, {
      workflow: requeued.workflow,
      action: 'job.retried',
      subjectType: 'job',
      subjectId: requeued.id,
      summary: `${describeType(requeued.type)} was queued again.`,
      detail: { type: requeued.type, taskKey: taskKeyOf(requeued) },
      ...payloadRefs(requeued),
    });
    return requeued;
  });
}

/**
 * Run a queued job of this workspace now instead of at its scheduled time, for example when a
 * provider says a result is ready. Idempotent: a job that is already due, running or finished is
 * left alone. Returns true when the job was moved.
 */
export async function wakeJob(ctx: Ctx, jobId: string): Promise<boolean> {
  assertWorkspaceWriter(ctx);
  const now = ctx.now();
  const [moved] = await ctx.db((tx) =>
    tx
      .update(jobs)
      .set({ runAt: now })
      .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, ctx.workspaceId), eq(jobs.status, 'queued'), sql`${jobs.runAt} > ${now.toISOString()}::timestamptz`))
      .returning({ id: jobs.id }),
  );
  if (moved) await afterCommit(() => wakeWorker());
  return Boolean(moved);
}

/** System, AI, editors, owners and verified provider events may wake a job; visitors and viewers may not. */
function assertWorkspaceWriter(ctx: Ctx): void {
  if (ctx.actor.type === 'webhook') return;
  requireRole(ctx, 'editor');
}

export interface JobFilters {
  status?: JobStatus | JobStatus[];
  type?: string;
  category?: JobCategory;
  /** Default 50, at most 200. */
  limit?: number;
}

/** Jobs of this workspace, newest first. */
export async function listJobs(ctx: Ctx, filters: JobFilters = {}): Promise<Job[]> {
  requireRole(ctx, 'viewer');
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 50)), 200);
  const statuses = filters.status === undefined ? null : Array.isArray(filters.status) ? filters.status : [filters.status];
  return ctx.db((tx) =>
    tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.workspaceId, ctx.workspaceId),
          ...(statuses ? [inArray(jobs.status, statuses)] : []),
          ...(filters.type ? [eq(jobs.type, filters.type)] : []),
          ...(filters.category ? [eq(jobs.category, filters.category)] : []),
        ),
      )
      .orderBy(desc(jobs.seq))
      .limit(limit),
  );
}

export async function getJob(ctx: Ctx, jobId: string): Promise<Job | null> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

/** Find a job by the task key it was queued with. */
export async function getJobByTaskKey(ctx: Ctx, taskKey: string): Promise<Job | null> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.taskKey, storedTaskKey(ctx.workspaceId, taskKey)), eq(jobs.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return rows[0] ?? null;
}
