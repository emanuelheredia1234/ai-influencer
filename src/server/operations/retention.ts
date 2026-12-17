/**
 * Retention (REQUIREMENTS O8): the daily `retention.sweep` system job.
 *
 * - Purges expired sessions and invitations (core).
 * - Expires rights grants past their date in every workspace (evidence), so sample pages stop
 *   being public when their grant ends.
 * - Applies each workspace's retention rules: the built-in purges (retention-purges.ts) delete
 *   page events, link clicks, visitor sessions and stale simulator records older than the
 *   cut-offs; every purge registered with `registerRetentionTask` runs too, and one registered
 *   under a built-in's name replaces it (the owning domain knows its tables best). Customer
 *   email addresses and payment bodies need commerce's purge; `retentionCoverage` says which
 *   rules are enforced so Settings can show the rest as not enforced yet.
 * - Keeps the recurring work queued: the next sweep, each workspace's order-feed watch, weekly
 *   review and (with a Higgsfield key) presenter usage check, each with a dated task key so
 *   nothing is queued twice.
 */
import type { RetentionRules } from '@/db/types';
import { errorMessage } from '@/lib/errors';
import { addDays, DAY, HOUR } from '@/lib/time';
import { enqueueJob, listJobs, logActivity, purgeExpiredIdentityRecords, systemCtx, type Ctx } from '@/server/core';
import { scheduleFeedWatch } from '@/server/commerce';
import { schedulePresenterUsageCheck } from '@/server/creative';
import { expireRightsGrants } from '@/server/evidence';
import { readAllWorkspaceIds, readSweepQueued } from './external-reads';
import { BUILT_IN_PURGES } from './retention-purges';
import { scheduleWeeklyReview } from './weekly';

/** Records older than these moments may be deleted (from the workspace's retention rules). */
export type RetentionCutoffs = Record<keyof RetentionRules, Date>;

export type RetentionTask = (ctx: Ctx, cutoffs: RetentionCutoffs) => Promise<number>;

const registry = ((globalThis as unknown as { __studioRetention?: Map<string, RetentionTask> }).__studioRetention ??= new Map());

/**
 * Register a purge for records a domain owns (e.g. 'traffic.events'). It receives a system
 * context of one workspace and the cut-off dates, deletes what is older, and returns how many
 * records it removed. Registering a name again replaces it.
 */
export function registerRetentionTask(name: string, task: RetentionTask): () => void {
  registry.set(name, task);
  return () => {
    if (registry.get(name) === task) registry.delete(name);
  };
}

export function registeredRetentionTasks(): string[] {
  return [...registry.keys()].sort();
}

/** Every purge the sweep runs: the built-in ones (unless replaced) and the registered ones. */
function activeTasks(): [string, RetentionTask][] {
  const out = new Map<string, RetentionTask>();
  for (const p of BUILT_IN_PURGES) out.set(p.name, p.run);
  for (const [name, task] of registry) out.set(name, task);
  return [...out.entries()];
}

/** Which purge enforces each retention rule ('not_enforced' when none does yet). */
const RULE_TASKS: Record<keyof RetentionRules, string[]> = {
  clicksDays: ['traffic.clicks'],
  eventsDays: ['traffic.events'],
  sessionsDays: ['traffic.sessions'],
  customerEmailDays: ['commerce.customer_emails'],
  paymentPayloadDays: ['commerce.payment_payloads'],
};

export interface RetentionCoverage {
  rule: keyof RetentionRules;
  enforcedBy: 'sweep' | 'owning_domain' | 'not_enforced';
  task: string | null;
}

/** For Settings: which retention rules the daily sweep enforces today. */
export function retentionCoverage(): RetentionCoverage[] {
  return (Object.keys(RULE_TASKS) as (keyof RetentionRules)[]).map((rule) => {
    const registered = RULE_TASKS[rule].find((name) => registry.has(name));
    if (registered) return { rule, enforcedBy: 'owning_domain', task: registered };
    const builtIn = BUILT_IN_PURGES.find((p) => p.rule === rule);
    return builtIn ? { rule, enforcedBy: 'sweep', task: builtIn.name } : { rule, enforcedBy: 'not_enforced', task: null };
  });
}

export function retentionCutoffs(rules: RetentionRules, now: Date): RetentionCutoffs {
  const at = (days: number) => new Date(now.getTime() - days * DAY);
  return {
    clicksDays: at(rules.clicksDays),
    eventsDays: at(rules.eventsDays),
    sessionsDays: at(rules.sessionsDays),
    customerEmailDays: at(rules.customerEmailDays),
    paymentPayloadDays: at(rules.paymentPayloadDays),
  };
}

export interface SweepResult {
  sessions: number;
  invites: number;
  workspaces: number;
  expiredGrants: number;
  purged: Record<string, number>;
  errors: string[];
  nextRunAt: Date;
}

function sweepKey(at: Date): string {
  return `retention.sweep:${at.toISOString().slice(0, 10)}`;
}

/** The next sweep: tomorrow at 03:00 UTC. */
export function nextSweepAt(now: Date): Date {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 3));
  return next.getTime() > now.getTime() + HOUR ? next : addDays(next, 1);
}

/** Queue the sweep for `at` (system job; idempotent per day). Must be called outside any database scope. */
export async function scheduleRetentionSweep(at: Date): Promise<void> {
  await enqueueJob(null, { type: 'retention.sweep', taskKey: sweepKey(at), payload: {}, runAt: at }, { now: at });
}

/**
 * Keep one workspace's recurring jobs queued: its weekly review, if nothing else has queued one,
 * its order-feed watch, and with a Higgsfield key its weekly presenter usage check.
 */
export async function ensureWorkspaceRecurring(ctx: Ctx): Promise<void> {
  await scheduleWeeklyReview(ctx);
  const watching = await listJobs(ctx, { type: 'feed.watch', status: ['queued', 'running'], limit: 1 });
  if (watching.length === 0) await ctx.db(() => scheduleFeedWatch(ctx));
  await schedulePresenterUsageCheck(ctx);
}

/** The `retention.sweep` job body. */
export async function runRetentionSweep(opts: { now: () => Date }): Promise<SweepResult> {
  const now = opts.now();
  const identity = await purgeExpiredIdentityRecords({ now });
  const result: SweepResult = { ...identity, workspaces: 0, expiredGrants: 0, purged: {}, errors: [], nextRunAt: nextSweepAt(now) };

  for (const workspaceId of await readAllWorkspaceIds()) {
    result.workspaces++;
    try {
      const ctx = await systemCtx(workspaceId, { now: opts.now, actorName: 'Retention sweep' });
      const grants = await expireRightsGrants(ctx);
      result.expiredGrants += grants.expired.length;
      const cutoffs = retentionCutoffs(ctx.workspace.settings.retention, now);
      const purged: Record<string, number> = {};
      for (const [name, task] of activeTasks()) {
        try {
          const n = await task(ctx, cutoffs);
          purged[name] = n;
          result.purged[name] = (result.purged[name] ?? 0) + n;
        } catch (error) {
          result.errors.push(`${name} in ${workspaceId}: ${errorMessage(error)}`);
        }
      }
      const removed = Object.values(purged).reduce((a, b) => a + b, 0);
      if (grants.expired.length > 0 || removed > 0) {
        await logActivity(ctx, {
          workflow: 'system',
          action: 'retention.swept',
          summary:
            `Retention sweep: ${grants.expired.length} expired ${grants.expired.length === 1 ? 'grant' : 'grants'} withdrawn` +
            `${removed > 0 ? `, ${removed} old records deleted under the retention rules` : ''}.`,
          detail: { expiredGrants: grants.expired, purged, cutoffs: Object.fromEntries(Object.entries(cutoffs).map(([k, v]) => [k, v.toISOString()])) },
        });
      }
      await ensureWorkspaceRecurring(ctx);
    } catch (error) {
      result.errors.push(`${workspaceId}: ${errorMessage(error)}`);
    }
  }
  await scheduleRetentionSweep(result.nextRunAt);
  return result;
}

/**
 * Make sure the sweep is queued (today's, if none is). Cheap and idempotent; the owner queue
 * calls it so the recurring work starts even when no boot step queued it.
 */
export async function ensureMaintenanceScheduled(ctx: Ctx): Promise<void> {
  if (!(await readSweepQueued())) await scheduleRetentionSweep(ctx.now());
  await ensureWorkspaceRecurring(ctx);
}
