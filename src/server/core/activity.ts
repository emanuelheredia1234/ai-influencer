import { and, desc, eq, sql } from 'drizzle-orm';
import { currentScope, withSystem } from '@/db/client';
import { accessLog, activityLog } from '@/db/schema';
import type { ActorType, WorkflowName } from '@/db/types';
import { newId } from '@/lib/ids';
import { requireRole, type Ctx } from './context';

export type ActivityEntry = typeof activityLog.$inferSelect;
export type AccessEntry = typeof accessLog.$inferSelect;

export interface ActivityInput {
  workflow: WorkflowName;
  /** Dotted verb, e.g. `claim.rejected`, `order.paid`, `publication.held`. */
  action: string;
  /** One plain sentence: what happened. No personal data. */
  summary: string;
  subjectType?: string | null;
  subjectId?: string | null;
  detail?: Record<string, unknown>;
  /** Set on every order-related entry so the whole trace is queryable by order. */
  orderId?: string | null;
  campaignId?: string | null;
  productId?: string | null;
}

const MAX_SUMMARY = 500;

/** Activity entry the demo seed writes first, before the sample has any job. */
export const DEMO_SEEDING_ACTION = 'demo.seeding';

/**
 * Activity entry the demo seed writes last, with the sample's clock in `detail.clock`. A sample
 * workspace with the first entry and without this one is still being created: the job queue
 * keeps general workers away from it.
 */
export const DEMO_SEEDED_ACTION = 'demo.seeded';

/**
 * The fixed clock of a finished sample workspace: the time its history stops. Null for every
 * other workspace and for a sample whose seed has not finished. Reports use it as "now" when
 * no period is chosen, so the sample shows its figures whatever the real date is.
 */
export async function sampleClock(ctx: Ctx): Promise<Date | null> {
  if (!ctx.workspace.isDemo) return null;
  const [row] = await ctx.db((tx) =>
    tx
      .select({ detail: activityLog.detail })
      .from(activityLog)
      .where(and(eq(activityLog.workspaceId, ctx.workspaceId), eq(activityLog.action, DEMO_SEEDED_ACTION)))
      .limit(1),
  );
  const clock = row?.detail.clock;
  const date = typeof clock === 'string' ? new Date(clock) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/**
 * Row values for an activity entry. Exported for the few core writers that already hold a
 * system transaction (identity changes); everything else calls `logActivity`.
 */
export function activityValues(
  ctx: Pick<Ctx, 'workspaceId' | 'actor' | 'now'>,
  input: ActivityInput,
): typeof activityLog.$inferInsert {
  return {
    id: newId('activity'),
    workspaceId: ctx.workspaceId,
    actorType: ctx.actor.type,
    actorId: ctx.actor.id,
    workflow: input.workflow,
    action: input.action,
    subjectType: input.subjectType ?? null,
    subjectId: input.subjectId ?? null,
    summary: input.summary.length > MAX_SUMMARY ? `${input.summary.slice(0, MAX_SUMMARY - 1)}…` : input.summary,
    detail: input.detail ?? {},
    orderId: input.orderId ?? null,
    campaignId: input.campaignId ?? null,
    productId: input.productId ?? null,
    createdAt: ctx.now(),
  };
}

/**
 * Append one entry to the activity trail. Call it inside the same `ctx.db` as the state change
 * it describes, so the entry exists exactly when the change does.
 */
export async function logActivity(ctx: Ctx, input: ActivityInput): Promise<ActivityEntry> {
  return ctx.db(async (tx) => {
    const [row] = await tx.insert(activityLog).values(activityValues(ctx, input)).returning();
    return row!;
  });
}

export interface ActivityFilters {
  orderId?: string;
  subject?: { type: string; id: string };
  campaignId?: string;
  productId?: string;
  workflow?: WorkflowName;
  /** Default 50, at most 500. */
  limit?: number;
  /** Activity id: return only entries older than this one (cursor for "load more"). */
  before?: string;
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(1, Math.trunc(limit)), max);
}

/** Newest first. Entries written at the same instant keep the order they were written in. */
export async function listActivity(ctx: Ctx, filters: ActivityFilters = {}): Promise<ActivityEntry[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) => {
    const conditions = [eq(activityLog.workspaceId, ctx.workspaceId)];
    if (filters.orderId) conditions.push(eq(activityLog.orderId, filters.orderId));
    if (filters.subject) {
      conditions.push(eq(activityLog.subjectType, filters.subject.type), eq(activityLog.subjectId, filters.subject.id));
    }
    if (filters.campaignId) conditions.push(eq(activityLog.campaignId, filters.campaignId));
    if (filters.productId) conditions.push(eq(activityLog.productId, filters.productId));
    if (filters.workflow) conditions.push(eq(activityLog.workflow, filters.workflow));
    if (filters.before) {
      // Compared in SQL at full timestamp precision, so a page boundary never skips an entry.
      conditions.push(sql`(${activityLog.createdAt}, ${activityLog.seq}) < (
        select c.created_at, c.seq from activity_log c
        where c.id = ${filters.before} and c.workspace_id = ${ctx.workspaceId}
      )`);
    }
    return tx
      .select()
      .from(activityLog)
      .where(and(...conditions))
      .orderBy(desc(activityLog.createdAt), desc(activityLog.seq))
      .limit(clampLimit(filters.limit, 50, 500));
  });
}

export interface AccessInput {
  /** Workspace of the requester; null for an anonymous public request. */
  workspaceId: string | null;
  actorType: ActorType;
  actorId: string | null;
  resourceType: string;
  resourceId: string;
  /** What was attempted, e.g. `download`, `render`, `delivery`. */
  action: string;
  decision: 'allow' | 'deny';
  reason: string;
}

/**
 * Record an access decision for a private object, including denials (REQUIREMENTS F6).
 *
 * Runs in its own system transaction so a denial is kept even though the caller then throws.
 * For the same reason it MUST be called outside every database scope, `withSystem` included:
 * inside one it would join that transaction and be rolled back with it. It throws there
 * instead. Resolve the token or record in the scope, return the decision, and log it after.
 */
export async function logAccess(entry: AccessInput, opts: { now?: Date } = {}): Promise<void> {
  if (currentScope()) {
    throw new Error('logAccess must be called outside any database scope: it records its decision in a transaction of its own.');
  }
  await withSystem(async (tx) => {
    await tx.insert(accessLog).values({
      id: newId('access'),
      workspaceId: entry.workspaceId,
      actorType: entry.actorType,
      actorId: entry.actorId,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      action: entry.action,
      decision: entry.decision,
      reason: entry.reason,
      ...(opts.now ? { createdAt: opts.now } : {}),
    });
  });
}

export interface AccessFilters {
  decision?: 'allow' | 'deny';
  resourceType?: string;
  resourceId?: string;
  /** Default 100, at most 500. */
  limit?: number;
}

/** Access decisions made for requests from this workspace, newest first. Owner only. */
export async function listAccessLog(ctx: Ctx, filters: AccessFilters = {}): Promise<AccessEntry[]> {
  requireRole(ctx, 'owner');
  return ctx.db((tx) => {
    const conditions = [eq(accessLog.workspaceId, ctx.workspaceId)];
    if (filters.decision) conditions.push(eq(accessLog.decision, filters.decision));
    if (filters.resourceType) conditions.push(eq(accessLog.resourceType, filters.resourceType));
    if (filters.resourceId) conditions.push(eq(accessLog.resourceId, filters.resourceId));
    return tx
      .select()
      .from(accessLog)
      .where(and(...conditions))
      .orderBy(desc(accessLog.createdAt), desc(accessLog.id))
      .limit(clampLimit(filters.limit, 100, 500));
  });
}
