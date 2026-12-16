import { and, asc, eq, inArray, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { rowsOf, type Tx } from '@/db/client';
import {
  campaigns,
  creatives,
  dependencies,
  holds,
  landingPages,
  landingPageVersions,
  links,
  offerVersions,
  presenterVersions,
  products,
  publications,
  scriptRevisions,
} from '@/db/schema';
import type { WorkflowName } from '@/db/types';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { logActivity } from './activity';
import { actorLabel, assertCanWrite, type Ctx } from './context';

export type Hold = typeof holds.$inferSelect;
export type DependsOnType = (typeof dependencies.$inferSelect)['dependsOnType'];

interface HoldTarget {
  table: PgTable;
  id: PgColumn;
  workspaceId: PgColumn;
  /** Column that mirrors the hold: `on_hold` while any hold on the row is active. */
  status: PgColumn;
  updatedAt?: PgColumn;
  /** Statuses in which the record is finished with; a change elsewhere no longer holds it. */
  retired: readonly string[];
  /**
   * Statuses in which the record is held together with anything it depends on: a hold placed
   * on one of its dependencies holds it too, at once, with the same reason and cause.
   */
  heldWithDependencies?: readonly string[];
  label: string;
}

/**
 * Subject types whose status column mirrors a hold. Core owns this map so every domain holds
 * and releases the same way. Other subject types can still be held; they just have no status
 * to mirror, and `assertNotHeld` is their only gate.
 */
const HOLD_TARGETS = {
  product: {
    table: products,
    id: products.id,
    workspaceId: products.workspaceId,
    status: products.status,
    updatedAt: products.updatedAt,
    retired: ['archived'],
    label: 'Product',
  },
  offer_version: {
    table: offerVersions,
    id: offerVersions.id,
    workspaceId: offerVersions.workspaceId,
    status: offerVersions.status,
    retired: ['superseded'],
    label: 'Offer version',
  },
  script_revision: {
    table: scriptRevisions,
    id: scriptRevisions.id,
    workspaceId: scriptRevisions.workspaceId,
    status: scriptRevisions.status,
    retired: ['superseded', 'rejected'],
    label: 'Script revision',
  },
  creative: {
    table: creatives,
    id: creatives.id,
    workspaceId: creatives.workspaceId,
    status: creatives.status,
    updatedAt: creatives.updatedAt,
    retired: ['rejected'],
    label: 'Creative',
  },
  publication: {
    table: publications,
    id: publications.id,
    workspaceId: publications.workspaceId,
    status: publications.status,
    updatedAt: publications.updatedAt,
    retired: ['cancelled', 'failed'],
    // F2 "hold affected posts": a post ready to go out stops as soon as its script or offer is held.
    heldWithDependencies: ['approved', 'scheduled'],
    label: 'Publication',
  },
  landing_page: {
    table: landingPages,
    id: landingPages.id,
    workspaceId: landingPages.workspaceId,
    status: landingPages.status,
    updatedAt: landingPages.updatedAt,
    retired: ['archived'],
    label: 'Landing page',
  },
  landing_page_version: {
    table: landingPageVersions,
    id: landingPageVersions.id,
    workspaceId: landingPageVersions.workspaceId,
    status: landingPageVersions.status,
    retired: ['retired'],
    label: 'Landing page version',
  },
  link: {
    table: links,
    id: links.id,
    workspaceId: links.workspaceId,
    status: links.status,
    retired: ['disabled'],
    label: 'Link',
  },
  campaign: {
    table: campaigns,
    id: campaigns.id,
    workspaceId: campaigns.workspaceId,
    status: campaigns.status,
    updatedAt: campaigns.updatedAt,
    retired: ['completed', 'archived'],
    label: 'Campaign',
  },
  presenter_version: {
    table: presenterVersions,
    id: presenterVersions.id,
    workspaceId: presenterVersions.workspaceId,
    status: presenterVersions.status,
    retired: ['retired'],
    label: 'Presenter version',
  },
} satisfies Record<string, HoldTarget>;

export type HoldSubjectType = keyof typeof HOLD_TARGETS;
export const HOLD_SUBJECT_TYPES = Object.keys(HOLD_TARGETS) as HoldSubjectType[];
export const ON_HOLD = 'on_hold';

function targetOf(subjectType: string): HoldTarget | null {
  return Object.hasOwn(HOLD_TARGETS, subjectType) ? HOLD_TARGETS[subjectType as HoldSubjectType] : null;
}

/** Read the mirrored status and lock the row, so concurrent holds on one subject take turns. */
async function lockSubjectStatus(tx: Tx, ctx: Ctx, target: HoldTarget, subjectId: string): Promise<string | null> {
  const result = await tx.execute(
    sql`select ${target.status} as status from ${target.table}
        where ${target.id} = ${subjectId} and ${target.workspaceId} = ${ctx.workspaceId} for update`,
  );
  const row = rowsOf<{ status: string }>(result)[0];
  return row ? row.status : null;
}

async function writeSubjectStatus(tx: Tx, ctx: Ctx, target: HoldTarget, subjectId: string, status: string): Promise<void> {
  const touch: SQL = target.updatedAt
    ? sql`, ${sql.identifier(target.updatedAt.name)} = ${ctx.now().toISOString()}::timestamptz`
    : sql``;
  await tx.execute(
    sql`update ${target.table} set ${sql.identifier(target.status.name)} = ${status}${touch}
        where ${target.id} = ${subjectId} and ${target.workspaceId} = ${ctx.workspaceId}`,
  );
}

function previousStatusOf(hold: Pick<Hold, 'detail'>): string | null {
  const value = hold.detail.previousStatus;
  return typeof value === 'string' && value !== ON_HOLD ? value : null;
}

/* ───────────── dependencies ───────────── */

export interface DependencyRef {
  type: DependsOnType;
  id: string;
  /** For `offer_field`: the field name, e.g. "price". */
  key?: string;
}

/**
 * Replace the dependency list of one draft, page or post (REQUIREMENTS E4, R2). Call it in the
 * same `ctx.db` that writes the dependent, and pass an empty list when it is retired.
 */
export async function setDependencies(
  ctx: Ctx,
  dependent: { dependentType: string; dependentId: string },
  deps: DependencyRef[],
): Promise<void> {
  assertCanWrite(ctx);
  const wanted = new Map<string, DependencyRef>();
  for (const dep of deps) wanted.set(`${dep.type}\u0000${dep.id}\u0000${dep.key ?? ''}`, dep);

  await ctx.db(async (tx) => {
    const scope = and(
      eq(dependencies.workspaceId, ctx.workspaceId),
      eq(dependencies.dependentType, dependent.dependentType),
      eq(dependencies.dependentId, dependent.dependentId),
    );
    const existing = await tx
      .select({
        id: dependencies.id,
        type: dependencies.dependsOnType,
        depId: dependencies.dependsOnId,
        key: dependencies.dependsOnKey,
      })
      .from(dependencies)
      .where(scope);
    const stale = existing.filter((row) => !wanted.has(`${row.type}\u0000${row.depId}\u0000${row.key}`)).map((row) => row.id);
    if (stale.length > 0) await tx.delete(dependencies).where(and(scope, inArray(dependencies.id, stale)));
    if (wanted.size > 0) {
      await tx
        .insert(dependencies)
        .values(
          [...wanted.values()].map((dep) => ({
            id: newId('dependency'),
            workspaceId: ctx.workspaceId,
            dependentType: dependent.dependentType,
            dependentId: dependent.dependentId,
            dependsOnType: dep.type,
            dependsOnId: dep.id,
            dependsOnKey: dep.key ?? '',
            createdAt: ctx.now(),
          })),
        )
        .onConflictDoNothing();
    }
  });
}

/** What a draft, page or post relies on. */
export async function listDependencies(
  ctx: Ctx,
  dependent: { dependentType: string; dependentId: string },
): Promise<DependencyRef[]> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(dependencies)
      .where(
        and(
          eq(dependencies.workspaceId, ctx.workspaceId),
          eq(dependencies.dependentType, dependent.dependentType),
          eq(dependencies.dependentId, dependent.dependentId),
        ),
      )
      .orderBy(asc(dependencies.dependsOnType), asc(dependencies.dependsOnId), asc(dependencies.dependsOnKey)),
  );
  return rows.map((row) => ({
    type: row.dependsOnType,
    id: row.dependsOnId,
    ...(row.dependsOnKey ? { key: row.dependsOnKey } : {}),
  }));
}

/** Everything recorded as relying on one claim, offer field, source version, grant or asset. */
export async function listDependents(ctx: Ctx, on: DependencyRef): Promise<{ dependentType: string; dependentId: string }[]> {
  const rows = await ctx.db((tx) =>
    tx
      .selectDistinct({ dependentType: dependencies.dependentType, dependentId: dependencies.dependentId })
      .from(dependencies)
      .where(
        and(
          eq(dependencies.workspaceId, ctx.workspaceId),
          eq(dependencies.dependsOnType, on.type),
          eq(dependencies.dependsOnId, on.id),
          ...(on.key !== undefined ? [eq(dependencies.dependsOnKey, on.key)] : []),
        ),
      )
      .orderBy(asc(dependencies.dependentType), asc(dependencies.dependentId)),
  );
  return rows;
}

/* ───────────── holds ───────────── */

export interface HoldInput {
  subjectType: HoldSubjectType | (string & {});
  subjectId: string;
  /** `price_mismatch`, `source_changed`, `rights_revoked`, `claim_rejected`, `budget`, … */
  reasonCode: string;
  /** Plain sentence shown to the owner. */
  reason: string;
  /** Old and new values, shown to the owner. */
  detail?: Record<string, unknown>;
  /** What caused the hold, so everything it caused can be released together. */
  causedByType?: string | null;
  causedById?: string | null;
  /** Workflow recorded on the activity entry. Default `system`. */
  workflow?: WorkflowName;
}

export interface PlacedHold {
  hold: Hold;
  /** False when the same hold (subject, reason code and cause) was already active. */
  created: boolean;
}

/**
 * Stop one specific thing, with a reason. Idempotent per (subject, reasonCode, cause): placing
 * it again returns the active hold. The subject's status becomes `on_hold`; the status it had
 * is saved in `hold.detail.previousStatus` and restored when its last hold is released.
 *
 * Every active hold of a subject carries the same saved status: the one the subject had when
 * it was last moved to `on_hold`. If its status was changed while it was held (an approval
 * withdrawn, say) and it is then held again, that newer status replaces the saved one on all
 * of its holds, so the order in which they are released later cannot bring an old one back.
 */
export async function placeHold(ctx: Ctx, input: HoldInput): Promise<PlacedHold> {
  assertCanWrite(ctx);
  if (!input.subjectType || !input.subjectId) throw new ValidationError('A hold needs a subject.');
  if (!input.reasonCode) throw new ValidationError('A hold needs a reason code.');
  const target = targetOf(input.subjectType);
  const causedByType = input.causedByType ?? null;
  const causedById = input.causedById ?? null;

  return ctx.db(async (tx) => {
    const sameHold = and(
      eq(holds.workspaceId, ctx.workspaceId),
      eq(holds.subjectType, input.subjectType),
      eq(holds.subjectId, input.subjectId),
      eq(holds.reasonCode, input.reasonCode),
      sql`coalesce(${holds.causedByType}, '') = ${causedByType ?? ''}`,
      sql`coalesce(${holds.causedById}, '') = ${causedById ?? ''}`,
      eq(holds.status, 'active'),
    );

    const activeOfSubject = and(
      eq(holds.workspaceId, ctx.workspaceId),
      eq(holds.subjectType, input.subjectType),
      eq(holds.subjectId, input.subjectId),
      eq(holds.status, 'active'),
    );

    let currentStatus: string | null = null;
    let previousStatus: string | null = null;
    if (target) {
      currentStatus = await lockSubjectStatus(tx, ctx, target, input.subjectId);
      if (currentStatus === null) throw new NotFoundError(target.label);
      if (currentStatus === ON_HOLD) {
        // Already held for another reason: carry the status its holds saved (they all agree).
        const others = await tx.select().from(holds).where(activeOfSubject).orderBy(asc(holds.createdAt), asc(holds.id));
        previousStatus = others.map(previousStatusOf).find((s) => s !== null) ?? null;
      } else {
        previousStatus = currentStatus;
      }
    }

    // Two attempts: the second only matters when the matching hold was released between our
    // insert conflicting with it and our reading it back.
    for (let attempt = 0; attempt < 2; attempt++) {
      const [inserted] = await tx
        .insert(holds)
        .values({
          id: newId('hold'),
          workspaceId: ctx.workspaceId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          reasonCode: input.reasonCode,
          reason: input.reason,
          detail: { ...(input.detail ?? {}), ...(target ? { previousStatus } : {}) },
          causedByType,
          causedById,
          status: 'active',
          createdAt: ctx.now(),
        })
        .onConflictDoNothing()
        .returning();

      if (!inserted) {
        const [existing] = await tx.select().from(holds).where(sameHold).limit(1);
        if (existing) return { hold: existing, created: false };
        continue;
      }

      if (target && currentStatus !== ON_HOLD) {
        // The subject is being moved to on_hold now, so this is the status to go back to.
        // Holds that were already active saved an older one; bring them in line.
        await tx
          .update(holds)
          .set({ detail: sql`jsonb_set(${holds.detail}, '{previousStatus}', to_jsonb(${currentStatus}::text))` })
          .where(and(activeOfSubject, ne(holds.id, inserted.id)));
        await writeSubjectStatus(tx, ctx, target, input.subjectId, ON_HOLD);
      }
      await logActivity(ctx, {
        workflow: input.workflow ?? 'system',
        action: 'hold.placed',
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        summary: `Held: ${input.reason}`,
        detail: { holdId: inserted.id, reasonCode: input.reasonCode, causedByType, causedById, previousStatus },
      });
      await holdWithDependency(ctx, tx, input);
      return { hold: inserted, created: true };
    }
    throw new Error('Could not place the hold: it kept changing underneath this request.');
  });
}

/**
 * A new hold on a subject also holds the records that follow their dependencies'
 * holds (`heldWithDependencies`) and are in one of those statuses. They carry the same reason
 * code and cause (the held subject when the hold has none), so releasing by that cause
 * releases them together.
 */
async function holdWithDependency(ctx: Ctx, tx: Tx, input: HoldInput): Promise<void> {
  const dependents = await listDependents(ctx, { type: input.subjectType as DependsOnType, id: input.subjectId });
  for (const dependent of dependents) {
    const target = targetOf(dependent.dependentType);
    if (!target?.heldWithDependencies) continue;
    const result = await tx.execute(
      sql`select ${target.status} as status from ${target.table}
          where ${target.id} = ${dependent.dependentId} and ${target.workspaceId} = ${ctx.workspaceId}`,
    );
    const status = rowsOf<{ status: string }>(result)[0]?.status;
    if (status === undefined || !target.heldWithDependencies.includes(status)) continue;
    await placeHold(ctx, {
      subjectType: dependent.dependentType,
      subjectId: dependent.dependentId,
      reasonCode: input.reasonCode,
      reason: input.reason,
      detail: { ...(input.detail ?? {}), heldWith: { subjectType: input.subjectType, subjectId: input.subjectId } },
      causedByType: input.causedByType ?? input.subjectType,
      causedById: input.causedById ?? input.subjectId,
      workflow: input.workflow,
    });
  }
}

export interface HeldSubject {
  subjectType: string;
  subjectId: string;
  hold: Hold;
  /** False when this subject already carried the same hold. */
  created: boolean;
}

/**
 * Hold everything recorded as depending on one thing, and nothing else (REQUIREMENTS E4, Q4).
 * With `key`, only dependents on that field are held. Dependents that are already retired
 * (superseded, rejected, archived …) are skipped. The cause defaults to the changed thing, so
 * `releaseHolds(ctx, { causedByType, causedById }, …)` undoes exactly this.
 */
export async function holdDependents(
  ctx: Ctx,
  on: DependencyRef,
  input: Pick<HoldInput, 'reasonCode' | 'reason' | 'detail' | 'causedByType' | 'causedById' | 'workflow'>,
): Promise<HeldSubject[]> {
  assertCanWrite(ctx);
  return ctx.db(async (tx) => {
    const dependents = await listDependents(ctx, on);
    const held: HeldSubject[] = [];
    for (const dependent of dependents) {
      const target = targetOf(dependent.dependentType);
      if (target) {
        const result = await tx.execute(
          sql`select ${target.status} as status from ${target.table}
              where ${target.id} = ${dependent.dependentId} and ${target.workspaceId} = ${ctx.workspaceId}`,
        );
        const status = rowsOf<{ status: string }>(result)[0]?.status;
        // A dependency row can outlive the record it describes; neither case is live work.
        if (status === undefined || target.retired.includes(status)) continue;
      }
      const placed = await placeHold(ctx, {
        subjectType: dependent.dependentType,
        subjectId: dependent.dependentId,
        reasonCode: input.reasonCode,
        reason: input.reason,
        detail: input.detail,
        causedByType: input.causedByType ?? on.type,
        causedById: input.causedById ?? on.id,
        workflow: input.workflow,
      });
      held.push({
        subjectType: dependent.dependentType,
        subjectId: dependent.dependentId,
        hold: placed.hold,
        created: placed.created,
      });
    }
    return held;
  });
}

/**
 * Which holds to release: everything one cause placed, everything on one subject, or (both
 * given) what one cause placed on one subject. `reasonCode` narrows any of them further.
 */
export type ReleaseBy =
  | { causedByType: string; causedById: string; reasonCode?: string }
  | { subjectType: string; subjectId: string; causedByType?: string; causedById?: string; reasonCode?: string };

export interface ReleasedSubject {
  subjectType: string;
  subjectId: string;
  released: Hold[];
  /** Holds for other reasons that keep the subject stopped. */
  stillHeld: number;
  /** Status put back on the subject, when this released its last hold. */
  restoredStatus: string | null;
}

/**
 * Release holds by cause (everything one change held), by subject, or by both. A subject goes
 * back to the status it had when it was last put on hold, and only when no other hold on it
 * is still active.
 */
export async function releaseHolds(
  ctx: Ctx,
  by: ReleaseBy,
  note: string,
  opts: { workflow?: WorkflowName } = {},
): Promise<ReleasedSubject[]> {
  assertCanWrite(ctx);
  const bySubject = 'subjectType' in by && Boolean(by.subjectType && by.subjectId);
  const byCause = Boolean(by.causedByType && by.causedById);
  // An empty selector must never mean "every hold in the workspace".
  if (!bySubject && !byCause) throw new ValidationError('Say which holds to release: a subject, a cause, or both.');

  return ctx.db(async (tx) => {
    const conditions = [eq(holds.workspaceId, ctx.workspaceId), eq(holds.status, 'active')];
    if ('subjectType' in by && bySubject) {
      conditions.push(eq(holds.subjectType, by.subjectType), eq(holds.subjectId, by.subjectId));
    }
    if (byCause) conditions.push(eq(holds.causedByType, by.causedByType!), eq(holds.causedById, by.causedById!));
    if (by.reasonCode) conditions.push(eq(holds.reasonCode, by.reasonCode));

    const candidates = await tx
      .selectDistinct({ subjectType: holds.subjectType, subjectId: holds.subjectId })
      .from(holds)
      .where(and(...conditions))
      .orderBy(asc(holds.subjectType), asc(holds.subjectId));

    const now = ctx.now();
    const results: ReleasedSubject[] = [];
    for (const subject of candidates) {
      const target = targetOf(subject.subjectType);
      // Same lock order as placeHold: the subject row first, then its holds.
      const currentStatus = target ? await lockSubjectStatus(tx, ctx, target, subject.subjectId) : null;
      const ofSubject = and(eq(holds.subjectType, subject.subjectType), eq(holds.subjectId, subject.subjectId));

      const released = await tx
        .update(holds)
        .set({ status: 'released', releasedAt: now, releasedBy: actorLabel(ctx), releaseNote: note })
        .where(and(...conditions, ofSubject))
        .returning();
      if (released.length === 0) continue;

      const remaining = await tx
        .select({ id: holds.id })
        .from(holds)
        .where(
          and(
            eq(holds.workspaceId, ctx.workspaceId),
            eq(holds.status, 'active'),
            ofSubject,
            notInArray(
              holds.id,
              released.map((h) => h.id),
            ),
          ),
        );

      let restoredStatus: string | null = null;
      if (target && remaining.length === 0 && currentStatus === ON_HOLD) {
        // Every hold that was active on the subject carries the same saved status (placeHold).
        restoredStatus = released.map(previousStatusOf).find((s) => s !== null) ?? null;
        if (restoredStatus) await writeSubjectStatus(tx, ctx, target, subject.subjectId, restoredStatus);
      }

      await logActivity(ctx, {
        workflow: opts.workflow ?? 'system',
        action: 'hold.released',
        subjectType: subject.subjectType,
        subjectId: subject.subjectId,
        summary: `Hold released: ${note}`,
        detail: {
          holdIds: released.map((h) => h.id),
          reasonCodes: [...new Set(released.map((h) => h.reasonCode))],
          stillHeld: remaining.length,
          restoredStatus,
        },
      });
      results.push({
        subjectType: subject.subjectType,
        subjectId: subject.subjectId,
        released,
        stillHeld: remaining.length,
        restoredStatus,
      });
    }
    return results;
  });
}

/** Active holds on one subject, oldest first. */
export async function activeHolds(ctx: Ctx, subjectType: string, subjectId: string): Promise<Hold[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(holds)
      .where(
        and(
          eq(holds.workspaceId, ctx.workspaceId),
          eq(holds.subjectType, subjectType),
          eq(holds.subjectId, subjectId),
          eq(holds.status, 'active'),
        ),
      )
      .orderBy(asc(holds.createdAt), asc(holds.id)),
  );
}

/** Every active hold in the workspace, optionally for one reason code, oldest first. */
export async function listActiveHolds(ctx: Ctx, filters: { reasonCode?: string; subjectType?: string } = {}): Promise<Hold[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(holds)
      .where(
        and(
          eq(holds.workspaceId, ctx.workspaceId),
          eq(holds.status, 'active'),
          ...(filters.reasonCode ? [eq(holds.reasonCode, filters.reasonCode)] : []),
          ...(filters.subjectType ? [eq(holds.subjectType, filters.subjectType)] : []),
        ),
      )
      .orderBy(asc(holds.createdAt), asc(holds.id)),
  );
}

/** Gate for anything that must not proceed while its subject is held. */
export async function assertNotHeld(ctx: Ctx, subjectType: string, subjectId: string): Promise<void> {
  const active = await activeHolds(ctx, subjectType, subjectId);
  const first = active[0];
  if (!first) return;
  throw new BlockedError('held', `On hold: ${first.reason}`, {
    subjectType,
    subjectId,
    holds: active.map((h) => ({ id: h.id, reasonCode: h.reasonCode, reason: h.reason })),
  });
}
