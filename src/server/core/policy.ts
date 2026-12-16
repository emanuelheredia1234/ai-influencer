import { and, asc, eq, sql } from 'drizzle-orm';
import { attentionItems, automationScopes, connectedAccounts, workspaces } from '@/db/schema';
import type { JobCategory, WorkflowName } from '@/db/types';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { localDayHour } from '@/lib/time';
import { logActivity } from './activity';
import { resolveAttention, upsertAttention, type AttentionItem } from './attention';
import { actorLabel, assertCanWrite, requireRole, type Ctx } from './context';
import { placeHold, releaseHolds, type Hold } from './holds';
import { cancelMarketingJobs } from './jobs';

/* ───────────── what needs the owner (REQUIREMENTS W2) ───────────── */

/** "Run privately": the studio may do these on its own, inside a reserved allowance. */
export const PRIVATE_ACTIONS = ['research.run', 'script.draft', 'receipt.reconcile', 'preview.create'] as const;

/** "Request approval": these always wait for the owner, whatever has been automated. */
export const OWNER_APPROVAL_ACTIONS = [
  'product.create',
  'presenter.voice',
  'presenter.likeness',
  'claim.approve',
  'account.connect',
  'price.change',
  'spend.increase',
  'publication.first_release',
] as const;

/** "Automate by scope": need the owner each time unless an automation scope covers them. */
export const AUTOMATABLE_ACTIONS = ['publication.publish', 'publication.schedule', 'render.create'] as const;

export type PrivateAction = (typeof PRIVATE_ACTIONS)[number];
export type OwnerApprovalAction = (typeof OWNER_APPROVAL_ACTIONS)[number];
export type AutomatableAction = (typeof AUTOMATABLE_ACTIONS)[number];
export type PolicyAction = PrivateAction | OwnerApprovalAction | AutomatableAction;

function isOwnerOnly(action: string): boolean {
  return (OWNER_APPROVAL_ACTIONS as readonly string[]).includes(action);
}

/**
 * True unless the action is one the studio may run privately. Automatable actions answer true
 * as well: ask `checkAutomation` whether a scope covers this particular run. An action this
 * list does not know needs the owner.
 */
export function requiresOwnerApproval(action: PolicyAction | (string & {})): boolean {
  return !(PRIVATE_ACTIONS as readonly string[]).includes(action);
}

/* ───────────── pause control (REQUIREMENTS W3) ───────────── */

const PAUSE_ATTENTION_KEY = 'workspace_paused';

/** Current pause state, read from the database (a context can be older than the pause). */
export async function getPauseState(
  ctx: Ctx,
): Promise<{ pausedAt: Date | null; reason: string | null; pausedBy: string | null }> {
  const rows = await ctx.db((tx) =>
    tx
      .select({ pausedAt: workspaces.pausedAt, reason: workspaces.pauseReason, pausedBy: workspaces.pausedBy })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspaceId))
      .limit(1),
  );
  return rows[0] ?? { pausedAt: null, reason: null, pausedBy: null };
}

/**
 * Gate for starting work. Marketing work stops while the workspace is paused; essential work
 * (payment reconciliation, delivery of paid purchases, opt-outs, refunds) never does.
 */
export async function assertNotPaused(ctx: Ctx, category: JobCategory): Promise<void> {
  if (category === 'essential') return;
  const state = await getPauseState(ctx);
  if (state.pausedAt) {
    throw new BlockedError('paused', 'Marketing work is paused for this workspace. Resume it to continue.', {
      pausedAt: state.pausedAt.toISOString(),
      reason: state.reason,
    });
  }
}

export interface PauseResult {
  pausedAt: Date;
  /** False when the workspace was already paused; nothing was changed. */
  changed: boolean;
  cancelled: number;
  cancelRequested: number;
}

/** Stop marketing work: cancel what is queued, ask what is running to stop. Owner only. */
export async function pauseWorkspace(ctx: Ctx, reason: string): Promise<PauseResult> {
  requireRole(ctx, 'owner');
  const now = ctx.now();
  const why = reason.trim() || 'Paused by the owner';

  return ctx.db(async (tx) => {
    const [paused] = await tx
      .update(workspaces)
      .set({ pausedAt: now, pausedBy: actorLabel(ctx), pauseReason: why })
      .where(and(eq(workspaces.id, ctx.workspaceId), sql`${workspaces.pausedAt} is null`))
      .returning({ pausedAt: workspaces.pausedAt });
    if (!paused) {
      const state = await getPauseState(ctx);
      if (!state.pausedAt) throw new NotFoundError('Workspace');
      return { pausedAt: state.pausedAt, changed: false, cancelled: 0, cancelRequested: 0 };
    }

    const { cancelled, cancelRequested } = await cancelMarketingJobs(ctx, `Workspace paused: ${why}`);
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'workspace.paused',
      subjectType: 'workspace',
      subjectId: ctx.workspaceId,
      summary: `Paused marketing work: ${why}`,
      detail: { reason: why, cancelled, cancelRequested },
    });
    await upsertAttention(ctx, {
      kind: 'info',
      code: 'workspace_paused',
      title: 'Marketing work is paused',
      body: `${why}. Queued marketing jobs were cancelled and running ones were asked to stop. Payments, deliveries and refunds keep working.`,
      actionLabel: 'Open settings',
      actionHref: '/app/settings',
      dedupeKey: PAUSE_ATTENTION_KEY,
    });
    return { pausedAt: now, changed: true, cancelled, cancelRequested };
  });
}

/** Lift the pause. Cancelled jobs stay cancelled; start the work again deliberately. Owner only. */
export async function resumeWorkspace(ctx: Ctx): Promise<{ changed: boolean }> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const [resumed] = await tx
      .update(workspaces)
      .set({ pausedAt: null, pausedBy: null, pauseReason: null })
      .where(and(eq(workspaces.id, ctx.workspaceId), sql`${workspaces.pausedAt} is not null`))
      .returning({ id: workspaces.id });
    if (!resumed) return { changed: false };
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'workspace.resumed',
      subjectType: 'workspace',
      subjectId: ctx.workspaceId,
      summary: 'Resumed marketing work.',
    });
    await resolveAttention(ctx, PAUSE_ATTENTION_KEY);
    return { changed: true };
  });
}

/* ───────────── automate by scope (REQUIREMENTS W2.3) ───────────── */

export type AutomationScope = typeof automationScopes.$inferSelect;

export interface AutomationScopeInput {
  action: AutomatableAction | (string & {});
  /** The named account this scope covers; null for actions that involve no account. */
  connectedAccountId?: string | null;
  /** Local days (0 = Sunday) and hours in the workspace timezone. `endHour` is exclusive, 24 = midnight. */
  timeWindow: { days: number[]; startHour: number; endHour: number };
  /** Total cost the scope may authorize. Zero allows only free actions. */
  maxCostMinor: number;
  /** Number of actions the scope may authorize. Zero allows none. */
  maxActions: number;
  validFrom: Date;
  validUntil: Date;
}

/** Let the studio repeat one action on one account, within limits. Owner only. */
export async function grantAutomationScope(ctx: Ctx, input: AutomationScopeInput): Promise<AutomationScope> {
  requireRole(ctx, 'owner');
  if (!input.action) throw new ValidationError('Name the action this scope allows.');
  if (isOwnerOnly(input.action)) {
    throw new ValidationError('That action always needs the owner and cannot be automated.');
  }
  const { days, startHour, endHour } = input.timeWindow;
  const validDays = days.length > 0 && days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  const validHours =
    Number.isInteger(startHour) &&
    Number.isInteger(endHour) &&
    startHour >= 0 &&
    startHour <= 23 &&
    endHour >= 1 &&
    endHour <= 24;
  if (!validDays || !validHours || startHour === endHour) {
    throw new ValidationError('Choose at least one day and a start and end hour that differ.');
  }
  for (const amount of [input.maxCostMinor, input.maxActions]) {
    if (!Number.isInteger(amount) || amount < 0) throw new ValidationError('Limits must be whole, non-negative numbers.');
  }
  if (input.validUntil.getTime() <= input.validFrom.getTime()) {
    throw new ValidationError('The scope must end after it starts.');
  }

  return ctx.db(async (tx) => {
    if (input.connectedAccountId) {
      const [account] = await tx
        .select({ id: connectedAccounts.id })
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), eq(connectedAccounts.id, input.connectedAccountId)))
        .limit(1);
      if (!account) throw new NotFoundError('Connected account');
    }
    const [scope] = await tx
      .insert(automationScopes)
      .values({
        id: newId('automationScope'),
        workspaceId: ctx.workspaceId,
        connectedAccountId: input.connectedAccountId ?? null,
        action: input.action,
        timeWindow: { days: [...new Set(days)].sort((a, b) => a - b), startHour, endHour },
        maxCostMinor: input.maxCostMinor,
        maxActions: input.maxActions,
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        status: 'active',
        grantedBy: actorLabel(ctx),
        createdAt: ctx.now(),
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'automation.granted',
      subjectType: 'automation_scope',
      subjectId: scope!.id,
      summary: `Allowed "${input.action}" to run without asking, up to ${input.maxActions} times.`,
      detail: {
        action: input.action,
        connectedAccountId: input.connectedAccountId ?? null,
        maxActions: input.maxActions,
        maxCostMinor: input.maxCostMinor,
        validFrom: input.validFrom.toISOString(),
        validUntil: input.validUntil.toISOString(),
      },
    });
    return scope!;
  });
}

/** Withdraw a scope. The next run of its action needs the owner again. Owner only. */
export async function revokeAutomationScope(ctx: Ctx, scopeId: string): Promise<AutomationScope> {
  requireRole(ctx, 'owner');
  const mine = and(eq(automationScopes.workspaceId, ctx.workspaceId), eq(automationScopes.id, scopeId));
  return ctx.db(async (tx) => {
    const [revoked] = await tx
      .update(automationScopes)
      .set({ status: 'revoked', revokedAt: ctx.now() })
      .where(and(mine, eq(automationScopes.status, 'active')))
      .returning();
    if (revoked) {
      await logActivity(ctx, {
        workflow: 'coordinator',
        action: 'automation.revoked',
        subjectType: 'automation_scope',
        subjectId: revoked.id,
        summary: `Withdrew permission for "${revoked.action}" to run without asking.`,
      });
      return revoked;
    }
    const [existing] = await tx.select().from(automationScopes).where(mine).limit(1);
    if (!existing) throw new NotFoundError('Automation scope');
    return existing;
  });
}

export async function listAutomationScopes(ctx: Ctx): Promise<AutomationScope[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(automationScopes)
      .where(eq(automationScopes.workspaceId, ctx.workspaceId))
      .orderBy(asc(automationScopes.createdAt), asc(automationScopes.id)),
  );
}

export type AutomationDenial =
  | 'owner_only'
  | 'paused'
  | 'no_scope'
  | 'not_yet_valid'
  | 'expired'
  | 'outside_window'
  | 'actions_used'
  | 'cost_exceeded'
  | 'account_not_connected';

export interface AutomationCheck {
  allowed: boolean;
  scopeId?: string;
  code: 'ok' | AutomationDenial;
  /** Plain sentence for the activity trail and the owner. */
  reason: string;
}

function inWindow(window: AutomationScope['timeWindow'], day: number, hour: number): boolean {
  if (!window.days.includes(day)) return false;
  return window.startHour < window.endHour
    ? hour >= window.startHour && hour < window.endHour
    : hour >= window.startHour || hour < window.endHour; // a window that runs past midnight
}

const DENIAL_TEXT: Record<AutomationDenial, string> = {
  owner_only: 'This action always needs the owner.',
  paused: 'Marketing work is paused.',
  no_scope: 'No automation scope covers this action on this account.',
  not_yet_valid: 'The automation scope has not started yet.',
  expired: 'The automation scope has ended.',
  outside_window: 'It is outside the hours this scope allows.',
  actions_used: 'The scope has no actions left.',
  cost_exceeded: 'This would exceed the cost the scope allows.',
  account_not_connected: 'The account is no longer connected, so its permission no longer holds.',
};

function deny(code: AutomationDenial, scopeId?: string): AutomationCheck {
  return { allowed: false, code, reason: DENIAL_TEXT[code], ...(scopeId ? { scopeId } : {}) };
}

/**
 * May this action run now without asking the owner? Checked at execution time, every time:
 * the scope's status and dates, the local day and hour, what it has left, and that the named
 * account is still connected ("Stop on revoked permission"). Read-only; call
 * `consumeAutomation` in the same `ctx.db` when the action actually goes ahead.
 */
export async function checkAutomation(
  ctx: Ctx,
  input: { action: AutomatableAction | (string & {}); connectedAccountId?: string | null; costMinor: number },
): Promise<AutomationCheck> {
  if (!Number.isInteger(input.costMinor) || input.costMinor < 0) {
    throw new ValidationError('The cost of an automated action must be a whole, non-negative amount.');
  }
  if (isOwnerOnly(input.action)) return deny('owner_only');
  const accountId = input.connectedAccountId ?? null;
  const now = ctx.now();

  return ctx.db(async (tx) => {
    const [workspace] = await tx
      .select({ pausedAt: workspaces.pausedAt })
      .from(workspaces)
      .where(eq(workspaces.id, ctx.workspaceId))
      .limit(1);
    if (workspace?.pausedAt) return deny('paused');

    const scopes = await tx
      .select()
      .from(automationScopes)
      .where(
        and(
          eq(automationScopes.workspaceId, ctx.workspaceId),
          eq(automationScopes.action, input.action),
          eq(automationScopes.status, 'active'),
          accountId === null
            ? sql`${automationScopes.connectedAccountId} is null`
            : eq(automationScopes.connectedAccountId, accountId),
        ),
      )
      .orderBy(asc(automationScopes.validUntil), asc(automationScopes.id));
    if (scopes.length === 0) return deny('no_scope');

    if (accountId !== null) {
      const [account] = await tx
        .select({ status: connectedAccounts.status, expiresAt: connectedAccounts.expiresAt })
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), eq(connectedAccounts.id, accountId)))
        .limit(1);
      const live = account?.status === 'connected' && (!account.expiresAt || account.expiresAt.getTime() > now.getTime());
      if (!live) return deny('account_not_connected', scopes[0]!.id);
    }

    const { day, hour } = localDayHour(now, ctx.workspace.settings.timezone);
    let firstDenial: AutomationCheck | null = null;
    for (const scope of scopes) {
      const denial: AutomationDenial | null =
        now.getTime() < scope.validFrom.getTime()
          ? 'not_yet_valid'
          : now.getTime() >= scope.validUntil.getTime()
            ? 'expired'
            : !inWindow(scope.timeWindow, day, hour)
              ? 'outside_window'
              : scope.usedActions + 1 > scope.maxActions
                ? 'actions_used'
                : scope.usedCostMinor + input.costMinor > scope.maxCostMinor
                  ? 'cost_exceeded'
                  : null;
      if (!denial) return { allowed: true, scopeId: scope.id, code: 'ok', reason: 'Covered by an automation scope.' };
      firstDenial ??= deny(denial, scope.id);
    }
    return firstDenial!;
  });
}

/**
 * Count one automated action against its scope. Atomic: the limits are re-checked in the same
 * statement, so two runs cannot both take the last allowed action. Throws when the scope no
 * longer covers it.
 */
export async function consumeAutomation(ctx: Ctx, scopeId: string, input: { costMinor: number }): Promise<AutomationScope> {
  assertCanWrite(ctx);
  if (!Number.isInteger(input.costMinor) || input.costMinor < 0) {
    throw new ValidationError('The cost of an automated action must be a whole, non-negative amount.');
  }
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const [used] = await tx
      .update(automationScopes)
      .set({
        usedActions: sql`${automationScopes.usedActions} + 1`,
        usedCostMinor: sql`${automationScopes.usedCostMinor} + ${input.costMinor}`,
      })
      .where(
        and(
          eq(automationScopes.workspaceId, ctx.workspaceId),
          eq(automationScopes.id, scopeId),
          eq(automationScopes.status, 'active'),
          sql`${automationScopes.usedActions} + 1 <= ${automationScopes.maxActions}`,
          sql`${automationScopes.usedCostMinor} + ${input.costMinor} <= ${automationScopes.maxCostMinor}`,
          sql`${automationScopes.validFrom} <= ${now.toISOString()}::timestamptz`,
          sql`${automationScopes.validUntil} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning();
    if (!used) {
      throw new BlockedError('automation_limit', 'The automation scope no longer covers this action. It needs the owner.', {
        scopeId,
      });
    }
    return used;
  });
}

/* ───────────── always stop (REQUIREMENTS W2.4) ───────────── */

export interface StopInput {
  /** `identity_dispute`, `rights_dispute`, `unexplained_spend`, `price_conflict`, `repeated_failure`, … */
  code: string;
  title: string;
  body: string;
  /** What to stop. Without one the stop is a queue item and a trail entry only. */
  subject?: { type: string; id: string };
  campaignId?: string | null;
  productId?: string | null;
  actionLabel?: string;
  actionHref?: string;
  detail?: Record<string, unknown>;
  workflow?: WorkflowName;
}

function stopKey(code: string, subject?: { type: string; id: string }): string {
  return `stop:${code}:${subject ? `${subject.type}:${subject.id}` : 'workspace'}`;
}

/** The hold a stop places is tagged with this cause, so clearing the stop releases exactly it. */
function stopCause(code: string): { causedByType: string; causedById: string } {
  return { causedByType: 'stop', causedById: code };
}

/**
 * "Always stop": hold the subject, put a HELD item in the owner's queue and record why.
 * Idempotent per code and subject, with or without a subject: raising a stop that is already
 * in force refreshes the queue item and adds nothing to the trail.
 */
export async function raiseStop(ctx: Ctx, input: StopInput): Promise<{ hold: Hold | null; attention: AttentionItem }> {
  assertCanWrite(ctx);
  const dedupeKey = stopKey(input.code, input.subject);
  return ctx.db(async (tx) => {
    const [before] = await tx
      .select({ status: attentionItems.status })
      .from(attentionItems)
      .where(and(eq(attentionItems.workspaceId, ctx.workspaceId), eq(attentionItems.dedupeKey, dedupeKey)))
      .limit(1);
    const placed = input.subject
      ? await placeHold(ctx, {
          subjectType: input.subject.type,
          subjectId: input.subject.id,
          reasonCode: input.code,
          reason: input.title,
          detail: input.detail,
          ...stopCause(input.code),
          workflow: input.workflow,
        })
      : null;
    const attention = await upsertAttention(ctx, {
      kind: 'held',
      code: input.code,
      title: input.title,
      body: input.body,
      actionLabel: input.actionLabel ?? 'Review',
      actionHref: input.actionHref ?? '/app',
      dedupeKey,
      subjectType: input.subject?.type ?? null,
      subjectId: input.subject?.id ?? null,
      campaignId: input.campaignId ?? null,
      productId: input.productId ?? null,
    });
    // On record already while its hold is active and its queue item open. It is news when the
    // hold is new, or when the item is new or had been closed and the condition came back.
    if (placed?.created || before?.status !== 'open') {
      await logActivity(ctx, {
        workflow: input.workflow ?? 'system',
        action: 'stop.raised',
        subjectType: input.subject?.type ?? null,
        subjectId: input.subject?.id ?? null,
        summary: `Stopped: ${input.title}`,
        detail: { code: input.code, ...(input.detail ?? {}) },
        campaignId: input.campaignId ?? null,
        productId: input.productId ?? null,
      });
    }
    return { hold: placed?.hold ?? null, attention };
  });
}

/**
 * A person has dealt with the cause of a stop: release the hold the stop placed and close its
 * queue item. Other holds on the same subject stay, including ones with the same reason code
 * that something else placed (a dependency hold whose own cause is still open).
 */
export async function clearStop(
  ctx: Ctx,
  stop: { code: string; subject?: { type: string; id: string } },
  note: string,
): Promise<void> {
  requireRole(ctx, 'owner');
  await ctx.db(async () => {
    if (stop.subject) {
      await releaseHolds(ctx, { subjectType: stop.subject.type, subjectId: stop.subject.id, ...stopCause(stop.code) }, note);
    }
    await resolveAttention(ctx, stopKey(stop.code, stop.subject));
    await logActivity(ctx, {
      workflow: 'system',
      action: 'stop.cleared',
      subjectType: stop.subject?.type ?? null,
      subjectId: stop.subject?.id ?? null,
      summary: `Stop cleared: ${note}`,
      detail: { code: stop.code },
    });
  });
}
