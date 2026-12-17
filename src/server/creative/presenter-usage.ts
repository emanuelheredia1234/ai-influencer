/**
 * Weekly Higgsfield usage check (presenter-video design §12, reconciliation).
 *
 * Higgsfield reports no cost per request, so its generations are settled at their quote (the
 * free estimate for the exact request, or the published rate). Once a week this compares
 * Higgsfield's usage analytics for the month (`GET /models/usage`, which Higgsfield calls "not a
 * billing record") with what this workspace recorded for its Higgsfield generations finished in
 * the same month, and raises an attention item when the two differ by more than 5 %. It never
 * changes a settled cost.
 *
 * Job `presenter_gen.reconcile`: essential (a free read that keeps cost oversight running
 * through a pause). Operations' daily upkeep queues it for every workspace with a Higgsfield
 * key (`schedulePresenterUsageCheck`); each run queues the next week's. Months are UTC
 * calendar months, as Higgsfield's daily buckets are.
 */
import { and, eq, gte, lt, lte, sql } from 'drizzle-orm';
import { presenterGenerations } from '@/db/schema';
import { errorMessage, isAppError } from '@/lib/errors';
import { DAY, HOUR, MINUTE } from '@/lib/time';
import { enqueueJob, logActivity, resolveAttention, upsertAttention, type Ctx, type Job, type JobOutcome } from '@/server/core';
import { resolveCredential } from '@/server/providers/credentials';
import { PresenterVideoError, microUsdToUsdString, readHiggsfieldUsage, type HiggsfieldUsage } from '@/server/providers/presenter-video';
import { providerOverrides } from './presenter-generations';

/** A month is flagged when the two sums differ by more than this fraction of what was recorded. */
export const USAGE_TOLERANCE = 0.05;
/** Gaps under 5 US cents are rounding between two sums of fractions of a cent: never flagged. */
export const USAGE_MIN_GAP_MICRO_USD = 50_000;
/** The previous month is checked once more during the first days of a month (its last days). */
const PREVIOUS_MONTH_GRACE_MS = 8 * DAY;
const USAGE_SUBJECT = 'presenter_usage';

export interface UsagePeriodCheck {
  /** `YYYY-MM` (UTC). */
  period: string;
  start: Date;
  end: Date;
  /** What this workspace recorded for its Higgsfield generations finished in the period (micro-USD). */
  recordedMicroUsd: number;
  generations: number;
  /** Higgsfield's analytics for the same range (micro-USD); null when they could not be read. */
  reportedMicroUsd: number | null;
  /** `match`: within 5 %; `mismatch`: flagged; `inconclusive`: incomplete analytics below the record. */
  verdict: 'match' | 'mismatch' | 'inconclusive';
}

export interface UsageCheckResult {
  checked: UsagePeriodCheck[];
  /** True when the workspace has no Higgsfield key (or is the sample workspace): nothing was read. */
  skipped: boolean;
  nextRunAt: Date | null;
}

/** The next weekly check: the coming Monday at 05:20 UTC, at least an hour after `now`. */
export function nextUsageCheckAt(now: Date): Date {
  const day = now.getUTCDay();
  const daysAhead = (8 - day) % 7;
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysAhead, 5, 20));
  return at.getTime() - now.getTime() >= HOUR ? at : new Date(at.getTime() + 7 * DAY);
}

function usageTaskKey(at: Date): string {
  return `presenter_gen.reconcile:${at.toISOString().slice(0, 10)}`;
}

/**
 * Queue this workspace's weekly usage check (idempotent per run date). Nothing for the sample
 * workspace or a workspace without a Higgsfield key. Call it outside any transaction.
 */
export async function schedulePresenterUsageCheck(ctx: Ctx, opts: { at?: Date } = {}): Promise<Job | null> {
  if (ctx.workspace.isDemo) return null;
  if (!(await resolveCredential(ctx, 'higgsfield'))) return null;
  const at = opts.at ?? nextUsageCheckAt(ctx.now());
  const { job } = await enqueueJob(ctx, { type: 'presenter_gen.reconcile', taskKey: usageTaskKey(at), payload: {}, runAt: at, maxAttempts: 3 });
  return job;
}

const monthOf = (d: Date) => d.toISOString().slice(0, 7);

interface UsagePeriod {
  period: string;
  start: Date;
  end: Date;
  /** This month so far ends now, and what finished at this very moment counts. */
  endInclusive: boolean;
}

/** The UTC months to compare at `now`: this month so far, and the previous one in its first days. */
export function usagePeriods(now: Date): UsagePeriod[] {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const out: UsagePeriod[] = [];
  if (now.getTime() - monthStart.getTime() >= HOUR) out.push({ period: monthOf(monthStart), start: monthStart, end: now, endInclusive: true });
  if (now.getTime() - monthStart.getTime() < PREVIOUS_MONTH_GRACE_MS) {
    const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    out.push({ period: monthOf(previous), start: previous, end: monthStart, endInclusive: false });
  }
  return out;
}

/** What the workspace recorded for Higgsfield generations finished in the period: the billed or quoted micro-USD of each charged one. */
async function recordedUsage(ctx: Ctx, { start, end, endInclusive }: UsagePeriod): Promise<{ microUsd: number; generations: number }> {
  const rows = await ctx.db((tx) =>
    tx
      .select({ meta: presenterGenerations.providerMeta, billed: presenterGenerations.billedMicroUsd })
      .from(presenterGenerations)
      .where(
        and(
          eq(presenterGenerations.workspaceId, ctx.workspaceId),
          eq(presenterGenerations.provider, 'higgsfield'),
          gte(presenterGenerations.finishedAt, start),
          endInclusive ? lte(presenterGenerations.finishedAt, end) : lt(presenterGenerations.finishedAt, end),
          sql`coalesce(${presenterGenerations.actualMinor}, 0) > 0`,
        ),
      ),
  );
  let microUsd = 0;
  for (const row of rows) {
    const quote = (row.meta.quote ?? {}) as Record<string, unknown>;
    const quoted = typeof quote.microUsd === 'number' && Number.isSafeInteger(quote.microUsd) && quote.microUsd >= 0 ? quote.microUsd : 0;
    microUsd += row.billed ?? quoted;
  }
  return { microUsd, generations: rows.length };
}

function verdictOf(recorded: number, usage: HiggsfieldUsage): UsagePeriodCheck['verdict'] {
  const reported = usage.totalMicroUsd;
  const gap = Math.abs(reported - recorded);
  const flagged = gap >= USAGE_MIN_GAP_MICRO_USD && (recorded === 0 || gap / recorded > USAGE_TOLERANCE);
  // Analytics with more pages than were read are a lower bound: only "more than recorded" is known.
  if (!usage.complete && reported <= recorded) return 'inconclusive';
  return flagged ? 'mismatch' : 'match';
}

const usd = (micro: number) => `$${microUsdToUsdString(Math.max(0, Math.round(micro)))}`;

/**
 * Compare Higgsfield's usage analytics with the recorded costs (job `presenter_gen.reconcile`).
 * Raises or clears one attention item per month; logs what it compared. Throws on a refused key
 * or an unreadable answer (the job retries later).
 */
export async function runPresenterUsageCheck(ctx: Ctx, opts: { signal?: AbortSignal } = {}): Promise<UsageCheckResult> {
  if (ctx.workspace.isDemo) return { checked: [], skipped: true, nextRunAt: null };
  const key = await resolveCredential(ctx, 'higgsfield');
  if (!key) return { checked: [], skipped: true, nextRunAt: null };
  const overrides = providerOverrides();
  const now = ctx.now();
  const checked: UsagePeriodCheck[] = [];
  for (const range of usagePeriods(now)) {
    const { period, start, end } = range;
    const recorded = await recordedUsage(ctx, range);
    const usage = await readHiggsfieldUsage({ apiKey: key.secret, fetch: overrides.fetch, baseUrl: overrides.baseUrls?.higgsfield }, { start, end, signal: opts.signal });
    const verdict = verdictOf(recorded.microUsd, usage);
    checked.push({ period, start, end, recordedMicroUsd: recorded.microUsd, generations: recorded.generations, reportedMicroUsd: usage.totalMicroUsd, verdict });
    const dedupeKey = `presenter_usage:${period}`;
    await ctx.db(async () => {
      if (verdict === 'mismatch') {
        await upsertAttention(ctx, {
          kind: 'review',
          code: 'presenter_usage_mismatch',
          title: 'Higgsfield usage differs from the recorded costs',
          body:
            `For ${period} so far, Higgsfield's usage analytics show ${usd(usage.totalMicroUsd)}${usage.complete ? '' : ' or more'}, and this studio recorded ` +
            `${usd(recorded.microUsd)} for its ${recorded.generations} Higgsfield ${recorded.generations === 1 ? 'request' : 'requests'} (at their quotes: Higgsfield reports no cost per request). ` +
            'They differ by more than 5 %. Compare them in the Higgsfield console: other apps using the same key count there too. The analytics are not a bill, so no recorded cost was changed.',
          actionLabel: 'Review budget',
          actionHref: '/app/budget',
          dedupeKey,
          subjectType: USAGE_SUBJECT,
          subjectId: period,
        });
      } else if (verdict === 'match') {
        await resolveAttention(ctx, dedupeKey);
      }
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'presenter.usage_checked',
        subjectType: USAGE_SUBJECT,
        subjectId: period,
        summary:
          `Higgsfield usage for ${period}: ${usd(usage.totalMicroUsd)}${usage.complete ? '' : ' or more'} in its analytics, ${usd(recorded.microUsd)} recorded here ` +
          `(${verdict === 'match' ? 'within 5 %' : verdict === 'mismatch' ? 'more than 5 % apart: flagged for review' : 'analytics incomplete, no conclusion'}).`,
        detail: { period, start: start.toISOString(), end: end.toISOString(), recordedMicroUsd: recorded.microUsd, reportedMicroUsd: usage.totalMicroUsd, complete: usage.complete, verdict },
      });
    });
  }
  const next = await schedulePresenterUsageCheck(ctx);
  return { checked, skipped: false, nextRunAt: next?.runAt ?? null };
}

/** Job `presenter_gen.reconcile`: provider trouble retries later (up to the job's attempts), never settles anything. */
export async function runPresenterUsageJob(ctx: Ctx, run: { signal?: AbortSignal }): Promise<JobOutcome> {
  try {
    const result = await runPresenterUsageCheck(ctx, { signal: run.signal });
    return { status: 'succeeded', result: { skipped: result.skipped, checked: result.checked.map((c) => ({ period: c.period, verdict: c.verdict })) } };
  } catch (error) {
    if (error instanceof PresenterVideoError) {
      return { status: 'retry', error: error.message, delayMs: error.retryAfterMs ?? 30 * MINUTE };
    }
    if (isAppError(error)) return { status: 'failed', error: error.message };
    return { status: 'retry', error: errorMessage(error), delayMs: 30 * MINUTE };
  }
}
