import { and, desc, eq, inArray, lt, lte, ne, or, sql } from 'drizzle-orm';
import { approvals } from '@/db/schema';
import type { WorkflowName } from '@/db/types';
import { BlockedError, ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { isMinorAmount } from '@/lib/money';
import { newId } from '@/lib/ids';
import { logActivity } from './activity';
import { resolveAttention, upsertAttention } from './attention';
import { actorLabel, assertCanWrite, requireRole, type Ctx } from './context';

export type Approval = typeof approvals.$inferSelect;

const LIVE = ['requested', 'approved'] as const;

/** Queue key of the "please review" item that belongs to an approval request. */
export function approvalAttentionKey(subjectType: string, subjectId: string): string {
  return `approval:${subjectType}:${subjectId}`;
}

export interface ApprovalRequest {
  subjectType: string;
  subjectId: string;
  /** Hash of exactly what is being approved. Any material edit changes it. */
  contentHash: string;
  /** Human-readable summary of what the hash covers (text, media, account, link, time, disclosure). */
  binding: Record<string, unknown>;
  /** Total cost shown to the owner with the request. */
  costMinor?: number | null;
  note?: string | null;
  /** After this moment the approval no longer applies. */
  expiresAt?: Date | null;
  workflow?: WorkflowName;
  /** When given, a REVIEW item is put in the owner's queue and closed again on decision. */
  attention?: {
    title: string;
    body: string;
    actionLabel: string;
    actionHref: string;
    campaignId?: string | null;
    productId?: string | null;
  };
}

const SUPERSEDED = 'Superseded by a newer version';
const COST_INCREASED = 'The cost increased after it was requested';
const WINDOW_ENDED = 'Approval window ended';

/** What a recorded approval lets the work cost: the total shown to the owner, or nothing. */
function costCoveredSql() {
  return sql`coalesce(${approvals.costMinor}, 0)`;
}

/** Trail entry and queue clean-up for approvals that just stopped applying. */
async function recordExpired(ctx: Ctx, expired: Approval[], workflow: WorkflowName): Promise<void> {
  const first = expired[0];
  if (!first) return;
  const reasons = [...new Set(expired.map((a) => a.expiredReason ?? 'expired'))];
  await logActivity(ctx, {
    workflow,
    action: 'approval.expired',
    subjectType: first.subjectType,
    subjectId: first.subjectId,
    summary: `Approval expired: ${reasons.join('; ')}`,
    detail: { approvalIds: expired.map((a) => a.id), reason: reasons.join('; ') },
  });
  // Its REVIEW item pointed at the version that no longer applies.
  await resolveAttention(ctx, approvalAttentionKey(first.subjectType, first.subjectId));
}

/**
 * Ask the owner to approve one exact version (REQUIREMENTS D3, W2.2).
 *
 * Idempotent per subject, hash and cost: asking again for the same version at no higher cost
 * returns the request (or the approval) that already exists. Asking for a different version,
 * or for the same content at a higher cost than was shown to the owner, expires whatever was
 * requested or approved before: an approval never carries over to edited content, and a
 * spend increase always goes back to the owner (W2). Each expiry is written to the trail and
 * takes its REVIEW item out of the queue.
 */
export async function requestApproval(ctx: Ctx, input: ApprovalRequest): Promise<Approval> {
  requireRole(ctx, 'editor');
  if (!input.subjectType || !input.subjectId) throw new ValidationError('An approval needs a subject.');
  if (!input.contentHash) throw new ValidationError('An approval needs the hash of the content it covers.');
  if (input.costMinor != null && !isMinorAmount(input.costMinor)) {
    throw new ValidationError('The cost shown with an approval must be a whole, non-negative amount.');
  }
  const now = ctx.now();
  if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) {
    throw new ValidationError('An approval request cannot expire in the past.');
  }
  const cost = input.costMinor ?? 0;
  const workflow = input.workflow ?? 'system';
  const subject = and(
    eq(approvals.workspaceId, ctx.workspaceId),
    eq(approvals.subjectType, input.subjectType),
    eq(approvals.subjectId, input.subjectId),
  );

  return ctx.db(async (tx) => {
    // Requests for one subject take turns, so "expire the old version, insert the new one"
    // of two different versions can never interleave, however many arrive at once.
    const lockKey = `approval:${ctx.workspaceId}:${input.subjectType}:${input.subjectId}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

    // A second pass is only ever needed when the live approval this request matched was
    // rejected or expired by someone else between the insert and the read below; nothing but
    // this function creates live approvals, so the second insert cannot conflict again.
    for (let attempt = 0; attempt < 2; attempt++) {
      const expired = await tx
        .update(approvals)
        .set({
          status: 'expired',
          expiredReason: sql`case
            when ${approvals.contentHash} <> ${input.contentHash} then ${SUPERSEDED}
            when ${approvals.expiresAt} <= ${now.toISOString()}::timestamptz then ${WINDOW_ENDED}
            else ${COST_INCREASED} end`,
        })
        .where(
          and(
            subject,
            inArray(approvals.status, LIVE),
            or(ne(approvals.contentHash, input.contentHash), lte(approvals.expiresAt, now), lt(costCoveredSql(), cost)),
          ),
        )
        .returning();
      await recordExpired(ctx, expired, workflow);

      const [inserted] = await tx
        .insert(approvals)
        .values({
          id: newId('approval'),
          workspaceId: ctx.workspaceId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          contentHash: input.contentHash,
          binding: input.binding,
          status: 'requested',
          costMinor: input.costMinor ?? null,
          note: input.note ?? null,
          requestedBy: actorLabel(ctx),
          requestedAt: now,
          expiresAt: input.expiresAt ?? null,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        await logActivity(ctx, {
          workflow,
          action: 'approval.requested',
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          summary: `Approval requested for ${input.subjectType.replaceAll('_', ' ')}.`,
          detail: { approvalId: inserted.id, contentHash: input.contentHash, costMinor: input.costMinor ?? null },
          campaignId: input.attention?.campaignId ?? null,
          productId: input.attention?.productId ?? null,
        });
        if (input.attention) {
          await upsertAttention(ctx, {
            kind: 'review',
            code: 'approval_request',
            dedupeKey: approvalAttentionKey(input.subjectType, input.subjectId),
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            ...input.attention,
          });
        }
        return inserted;
      }

      const [live] = await tx
        .select()
        .from(approvals)
        .where(and(subject, inArray(approvals.status, LIVE)))
        .limit(1);
      if (live && live.contentHash === input.contentHash) return live;
    }
    throw new ConflictError('This item is being changed by someone else. Reload and try again.');
  });
}

/**
 * Record the owner's decision on a request. Owner only. Deciding the same way twice is a
 * no-op; anything else that is no longer waiting (decided otherwise, expired) is a conflict.
 */
export async function decideApproval(
  ctx: Ctx,
  approvalId: string,
  decision: 'approved' | 'rejected',
  note?: string,
  opts: { workflow?: WorkflowName } = {},
): Promise<Approval> {
  requireRole(ctx, 'owner');
  const now = ctx.now();
  const mine = and(eq(approvals.id, approvalId), eq(approvals.workspaceId, ctx.workspaceId));

  type Outcome = { approval: Approval } | { expired: true };
  const outcome = await ctx.db(async (tx): Promise<Outcome> => {
    const [lapsed] = await tx
      .update(approvals)
      .set({ status: 'expired', expiredReason: WINDOW_ENDED })
      .where(and(mine, eq(approvals.status, 'requested'), lte(approvals.expiresAt, now)))
      .returning();
    if (lapsed) {
      await recordExpired(ctx, [lapsed], opts.workflow ?? 'system');
      return { expired: true };
    }

    const [decided] = await tx
      .update(approvals)
      .set({ status: decision, decidedBy: actorLabel(ctx), decidedAt: now, ...(note !== undefined ? { note } : {}) })
      .where(and(mine, eq(approvals.status, 'requested')))
      .returning();

    if (!decided) {
      const [existing] = await tx.select().from(approvals).where(mine).limit(1);
      if (!existing) throw new NotFoundError('Approval request');
      if (existing.status === decision) return { approval: existing };
      throw new ConflictError(
        existing.status === 'expired'
          ? `This request expired (${existing.expiredReason ?? 'the content changed'}). Ask for a fresh approval.`
          : `This request was already ${existing.status}.`,
        { status: existing.status },
      );
    }

    await logActivity(ctx, {
      workflow: opts.workflow ?? 'system',
      action: `approval.${decision}`,
      subjectType: decided.subjectType,
      subjectId: decided.subjectId,
      summary: `${decision === 'approved' ? 'Approved' : 'Rejected'} ${decided.subjectType.replaceAll('_', ' ')}.`,
      detail: { approvalId: decided.id, contentHash: decided.contentHash, costMinor: decided.costMinor, note: note ?? null },
    });
    await resolveAttention(ctx, approvalAttentionKey(decided.subjectType, decided.subjectId));
    return { approval: decided };
  });

  // Thrown after the scope closes so marking the request expired is kept.
  if ('expired' in outcome) {
    throw new BlockedError('approval_expired', 'This request expired before it was decided. Ask for a fresh approval.');
  }
  return outcome.approval;
}

export interface ApprovalCover {
  /**
   * What the work is about to cost. An approval covers it only up to the total that was shown
   * to the owner when they approved (none shown = no cost approved).
   */
  costMinor?: number | null;
}

/**
 * The approval that covers exactly this version, or null. Requires status `approved`, the same
 * content hash, an expiry that has not passed and, when `cover.costMinor` is given, an approved
 * cost of at least that much.
 */
export async function getValidApproval(
  ctx: Ctx,
  subjectType: string,
  subjectId: string,
  contentHash: string,
  cover: ApprovalCover = {},
): Promise<Approval | null> {
  const now = ctx.now();
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.workspaceId, ctx.workspaceId),
          eq(approvals.subjectType, subjectType),
          eq(approvals.subjectId, subjectId),
          eq(approvals.contentHash, contentHash),
          eq(approvals.status, 'approved'),
        ),
      )
      .orderBy(desc(approvals.decidedAt))
      .limit(1),
  );
  const approval = rows[0];
  if (!approval) return null;
  if (approval.expiresAt && approval.expiresAt.getTime() <= now.getTime()) return null;
  if ((cover.costMinor ?? 0) > (approval.costMinor ?? 0)) return null;
  return approval;
}

/** Like `getValidApproval`, but throws `BlockedError('not_approved')` when there is none. */
export async function requireValidApproval(
  ctx: Ctx,
  subjectType: string,
  subjectId: string,
  contentHash: string,
  cover: ApprovalCover = {},
): Promise<Approval> {
  const approval = await getValidApproval(ctx, subjectType, subjectId, contentHash, cover);
  if (approval) return approval;
  throw new BlockedError('not_approved', 'This version has not been approved. Any edit needs a fresh approval.', {
    subjectType,
    subjectId,
  });
}

/**
 * Expire every requested or approved approval of a subject, e.g. after a material edit or when
 * a source it relies on changed. Returns what was expired.
 */
export async function expireApprovals(
  ctx: Ctx,
  subjectType: string,
  subjectId: string,
  reason: string,
  opts: { workflow?: WorkflowName } = {},
): Promise<Approval[]> {
  assertCanWrite(ctx);
  return ctx.db(async (tx) => {
    const expired = await tx
      .update(approvals)
      .set({ status: 'expired', expiredReason: reason })
      .where(
        and(
          eq(approvals.workspaceId, ctx.workspaceId),
          eq(approvals.subjectType, subjectType),
          eq(approvals.subjectId, subjectId),
          inArray(approvals.status, LIVE),
        ),
      )
      .returning();
    await recordExpired(ctx, expired, opts.workflow ?? 'system');
    return expired;
  });
}

export interface ApprovalFilters {
  subject?: { type: string; id: string };
  status?: Approval['status'];
  /** Default 50, at most 200. */
  limit?: number;
}

/** Approval history, newest request first. */
export async function listApprovals(ctx: Ctx, filters: ApprovalFilters = {}): Promise<Approval[]> {
  requireRole(ctx, 'viewer');
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 50)), 200);
  return ctx.db((tx) =>
    tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.workspaceId, ctx.workspaceId),
          ...(filters.subject
            ? [eq(approvals.subjectType, filters.subject.type), eq(approvals.subjectId, filters.subject.id)]
            : []),
          ...(filters.status ? [eq(approvals.status, filters.status)] : []),
        ),
      )
      .orderBy(desc(approvals.requestedAt), desc(approvals.id))
      .limit(limit),
  );
}
