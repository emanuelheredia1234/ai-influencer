/**
 * The weekly review (REQUIREMENTS Q4, K2, X4): one experiment with its estimated cost, the
 * evidence it rests on and the version to roll back to, plus the owner's three questions.
 * The recommendation itself comes from measurement (rules in code); operations turns it into
 * a proposal in the decision log and one REVIEW row in the owner's queue.
 */
import { and, desc, eq } from 'drizzle-orm';
import { decisions } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { NotFoundError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import { addDays, DAY } from '@/lib/time';
import { actorLabel, enqueueJob, getBudgetSummary, getPauseState, logActivity, requireRole, resolveAttention, retryJob, upsertAttention, type Ctx, type Job } from '@/server/core';
import { latestApprovedRevision, listCampaigns, listCreatives } from '@/server/creative';
import { recommendation, type Recommendation } from '@/server/measurement';
import { listLandingPages } from '@/server/traffic';

export interface WeeklyEvidence {
  label: string;
  value: string;
  evidence: EvidenceLabel;
}

export interface WeeklyReview {
  /** ISO week in the workspace time zone, e.g. "2026-W51". */
  week: string;
  period: string;
  status: Recommendation['status'];
  experiment: {
    title: string;
    nextStep: string;
    /** What the experiment may cost at most, in minor units. 0 when it is a fix, not a paid test. */
    estimatedCostMinor: number;
    currency: string;
    costBasis: string;
    uncertainty: string;
  };
  evidence: WeeklyEvidence[];
  rollback: { ref: string; description: string };
  /** K2: can the app observe the sale, did orders cover listed costs, is there enough evidence to expand. */
  questions: { question: string; answer: string }[];
  /**
   * 'stored': the proposal the review job recorded for this week, exactly as the owner decides
   * on it. 'live': no proposal is stored yet, so this is computed now and cannot be decided.
   */
  source: 'stored' | 'live';
  /** When the stored proposal was made (null for a live computation). */
  proposedAt: Date | null;
  /** Stored proposal and the owner's decision, once the review job has run. */
  decision: { id: string; decision: string; decidedBy: string; decidedAt: Date; reason: string } | null;
}

/** ISO 8601 week of a date, read in a time zone: "2026-W51". */
export function isoWeek(date: Date, timeZone = 'UTC'): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const local = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  const day = local.getUTCDay() || 7;
  local.setUTCDate(local.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(local.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((local.getTime() - yearStart) / DAY + 1) / 7);
  return `${local.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function costOf(rec: Recommendation, clipCostMinor: number): { minor: number; basis: string } {
  if (rec.status === 'disabled') return { minor: 0, basis: 'No spending: sales cannot be observed, so the step is a connection, not a test.' };
  if (rec.diagnosis.earliest) return { minor: 0, basis: 'No production cost: the first check is a fix to the path, not a new video.' };
  if (rec.verdict) return { minor: clipCostMinor, basis: 'One new clip at the assumed cost per finished clip, reserved before it renders.' };
  return { minor: 0, basis: 'No spending until there is a comparison to act on.' };
}

function evidenceOf(rec: Recommendation): WeeklyEvidence[] {
  const out: WeeklyEvidence[] = [{ label: 'Order feed', value: rec.feed.reason, evidence: rec.status === 'disabled' ? 'unknown' : 'observed' }];
  if (rec.readings) {
    const r = rec.readings;
    out.push({ label: 'Linked paid orders', value: String(r.linkedOrders), evidence: 'observed' });
    if (r.sessions !== null) out.push({ label: 'Tracked sessions', value: String(r.sessions), evidence: 'observed' });
    out.push({ label: 'Gross from linked orders', value: formatMoney(r.grossMinor, r.currency), evidence: 'observed' });
  }
  if (rec.verdict) {
    out.push({
      label: 'Comparison',
      value: `${rec.verdict.better.label} ahead on ${rec.verdict.totalOrders} linked orders${rec.verdict.couldBeChance ? '; the gap could still be chance' : ''}`,
      evidence: 'modeled',
    });
  }
  if (rec.diagnosis.earliest) out.push({ label: 'Earliest weak step', value: rec.diagnosis.earliest.observation, evidence: 'observed' });
  out.push({ label: 'What the numbers show', value: rec.body, evidence: rec.evidence });
  return out;
}

/** What stays in place if the experiment is declined or rolled back: the approved scripts and the live page version. */
async function rollbackOf(ctx: Ctx): Promise<{ ref: string; description: string }> {
  const campaigns = (await listCampaigns(ctx)).filter((c) => c.status === 'active' || c.status === 'preview' || c.status === 'draft');
  const parts: string[] = [];
  const words: string[] = [];
  const campaign = campaigns.find((c) => c.status === 'active') ?? campaigns[0] ?? null;
  if (campaign) {
    const scripts: string[] = [];
    for (const creative of await listCreatives(ctx, { campaignId: campaign.id })) {
      const approved = await latestApprovedRevision(ctx, creative.id);
      if (approved) scripts.push(`${creative.code}@r${approved.revisionNo}`);
    }
    parts.push(`campaign:${campaign.code}`, ...scripts);
    words.push(
      scripts.length > 0
        ? `Campaign ${campaign.code} with its approved scripts (${scripts.map((s) => s.replace('@r', ' revision ')).join(', ')})`
        : `Campaign ${campaign.code} as it is now`,
    );
  }
  const page = (await listLandingPages(ctx)).find((p) => p.currentLabel);
  if (page?.currentLabel) {
    parts.push(`page:${page.slug}@${page.currentLabel}`);
    words.push(`landing page /p/${page.slug} at version ${page.currentLabel}`);
  }
  return parts.length > 0
    ? { ref: parts.join(';'), description: `${words.join(' and ')}. Declining or rolling back keeps exactly these.` }
    : { ref: 'none', description: 'Nothing is live yet, so there is nothing to roll back.' };
}

type DecisionRow = typeof decisions.$inferSelect;

async function storedRow(ctx: Ctx, week: string): Promise<DecisionRow | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(decisions)
      .where(and(eq(decisions.workspaceId, ctx.workspaceId), eq(decisions.scope, 'weekly_review'), eq(decisions.subjectId, week)))
      .orderBy(desc(decisions.decidedAt))
      .limit(1),
  );
  return row ?? null;
}

function decisionOf(row: DecisionRow): NonNullable<WeeklyReview['decision']> {
  return { id: row.id, decision: row.decision, decidedBy: row.decidedBy, decidedAt: row.decidedAt, reason: row.reason };
}

const PROPOSAL_PREFIX = /^(Proposed|Accepted|Kept the current version instead of): /;

/** What the review job stored with a proposal, so the owner later sees exactly that. */
interface StoredProposal {
  evidence?: WeeklyEvidence[];
  questions?: { question: string; answer: string }[];
  nextStep?: string;
  costBasis?: string;
  title?: string;
  uncertainty?: string;
  currency?: string;
  period?: string;
  status?: Recommendation['status'];
  rollbackDescription?: string;
  proposedAt?: string;
}

/** The stored proposal of a week, as it was proposed (the owner's decision does not rewrite it). */
function reviewFromRow(row: DecisionRow, fallbackCurrency: string): WeeklyReview {
  const p = (row.evidence ?? {}) as StoredProposal;
  return {
    week: row.subjectId ?? '',
    period: p.period ?? row.subjectId ?? '',
    status: p.status ?? 'needs_data',
    experiment: {
      title: p.title ?? row.decision.replace(PROPOSAL_PREFIX, ''),
      nextStep: p.nextStep ?? '',
      estimatedCostMinor: row.costMinor ?? 0,
      currency: p.currency ?? fallbackCurrency,
      costBasis: p.costBasis ?? '',
      uncertainty: p.uncertainty ?? row.reason,
    },
    evidence: Array.isArray(p.evidence) ? p.evidence : [],
    rollback: {
      ref: row.rollbackRef ?? 'none',
      description: p.rollbackDescription ?? (row.rollbackRef && row.rollbackRef !== 'none' ? `Keeps ${row.rollbackRef}.` : 'Nothing was live, so there was nothing to roll back.'),
    },
    questions: Array.isArray(p.questions) ? p.questions : [],
    source: 'stored',
    proposedAt: p.proposedAt ? new Date(p.proposedAt) : row.decidedAt,
    decision: decisionOf(row),
  };
}

/** This week's review computed from the numbers as they are now. */
async function computeWeeklyReview(ctx: Ctx): Promise<WeeklyReview> {
  const rec = await recommendation(ctx);
  const budget = await getBudgetSummary(ctx);
  const currency = budget?.currency ?? ctx.workspace.settings.currency;
  const cost = costOf(rec, ctx.workspace.settings.assumedClipCostMinor);
  const week = isoWeek(ctx.now(), ctx.workspace.settings.timezone);
  return {
    week,
    period: rec.period,
    status: rec.status,
    experiment: {
      title: rec.title,
      nextStep: rec.nextStep,
      estimatedCostMinor: cost.minor,
      currency,
      costBasis: cost.basis,
      uncertainty: rec.uncertainty,
    },
    evidence: evidenceOf(rec),
    rollback: await rollbackOf(ctx),
    questions: rec.questions,
    source: 'live',
    proposedAt: null,
    decision: null,
  };
}

/**
 * This week's review. Once the review job has stored the week's proposal, this is that stored
 * proposal (experiment, cost, evidence, questions and rollback version), so what the owner
 * sees next to Accept / Keep is exactly what the decision records. Before that it is computed
 * now and marked `source: 'live'`.
 */
export async function weeklyReview(ctx: Ctx): Promise<WeeklyReview> {
  requireRole(ctx, 'viewer');
  const week = isoWeek(ctx.now(), ctx.workspace.settings.timezone);
  const row = await storedRow(ctx, week);
  if (row) return reviewFromRow(row, ctx.workspace.settings.currency);
  return computeWeeklyReview(ctx);
}

export function weeklyAttentionKey(week: string): string {
  return `weekly_review:${week}`;
}

/**
 * The `review.weekly` job: store this week's proposal once (unique per week), put one REVIEW
 * row in the owner's queue and queue next week's review. Returns the stored proposal.
 */
export async function runWeeklyReview(ctx: Ctx): Promise<WeeklyReview> {
  const week = isoWeek(ctx.now(), ctx.workspace.settings.timezone);
  if (!(await storedRow(ctx, week))) {
    const review = await computeWeeklyReview(ctx);
    const money = formatMoney(review.experiment.estimatedCostMinor, review.experiment.currency);
    const stored: StoredProposal = {
      evidence: review.evidence,
      questions: review.questions,
      nextStep: review.experiment.nextStep,
      costBasis: review.experiment.costBasis,
      title: review.experiment.title,
      uncertainty: review.experiment.uncertainty,
      currency: review.experiment.currency,
      period: review.period,
      status: review.status,
      rollbackDescription: review.rollback.description,
      proposedAt: ctx.now().toISOString(),
    };
    await ctx.db(async (tx) => {
      const [inserted] = await tx
        .insert(decisions)
        .values({
          id: newId('decision'),
          workspaceId: ctx.workspaceId,
          scope: 'weekly_review',
          subjectType: 'week',
          subjectId: review.week,
          question: 'What should change next week?',
          decision: `Proposed: ${review.experiment.title}`,
          reason: review.experiment.uncertainty,
          evidence: stored as Record<string, unknown>,
          costMinor: review.experiment.estimatedCostMinor,
          rollbackRef: review.rollback.ref,
          decidedBy: 'ai',
          proposedBy: 'operations.weekly_review',
          decidedAt: ctx.now(),
        })
        .onConflictDoNothing()
        .returning();
      if (!inserted) return;
      // A week with nothing to compare is recorded, but does not take a row in the owner's queue.
      if (review.status !== 'needs_data') await upsertAttention(ctx, {
        kind: 'review',
        code: 'weekly_review',
        title: `Weekly review: ${review.experiment.title}`,
        body: `One experiment, estimated cost ${money}. ${review.experiment.uncertainty} Rollback: ${review.rollback.description}`,
        actionLabel: 'Open weekly review',
        actionHref: '/app#weekly-review',
        dedupeKey: weeklyAttentionKey(review.week),
      });
      await logActivity(ctx, {
        workflow: 'measurement',
        action: 'weekly_review.proposed',
        subjectType: 'decision',
        subjectId: inserted.id,
        summary: `Weekly review ${review.week}: proposed "${review.experiment.title}" at up to ${money}.`,
        detail: { week: review.week, costMinor: review.experiment.estimatedCostMinor, rollbackRef: review.rollback.ref, status: review.status },
      });
    });
  }
  await scheduleWeeklyReview(ctx, addDays(ctx.now(), 7));
  const row = await storedRow(ctx, week);
  if (!row) throw new NotFoundError('Weekly review');
  return reviewFromRow(row, ctx.workspace.settings.currency);
}

/**
 * Queue the review of the week that contains `at` (idempotent per week). While marketing work is
 * paused nothing is queued (returns null). A review of that week that a pause cancelled is
 * queued again, unless the week's proposal is already stored, so a pause never costs the owner
 * the week's decision once work resumes.
 */
export async function scheduleWeeklyReview(ctx: Ctx, at: Date = ctx.now()): Promise<Job | null> {
  if ((await getPauseState(ctx)).pausedAt) return null;
  const week = isoWeek(at, ctx.workspace.settings.timezone);
  const { job } = await enqueueJob(ctx, { type: 'review.weekly', taskKey: `review.weekly:${week}`, payload: { week }, runAt: at });
  if (job.status === 'cancelled' && !(await storedRow(ctx, week))) return retryJob(ctx, job.id);
  return job;
}

/** The owner accepts the proposed experiment, or keeps the current version. Owner only. */
export async function decideWeeklyReview(ctx: Ctx, week: string, choice: 'accept' | 'keep', note?: string): Promise<void> {
  requireRole(ctx, 'owner');
  await ctx.db(async (tx) => {
    const [row] = await tx
      .select()
      .from(decisions)
      .where(and(eq(decisions.workspaceId, ctx.workspaceId), eq(decisions.scope, 'weekly_review'), eq(decisions.subjectId, week)))
      .limit(1)
      .for('update');
    if (!row) throw new NotFoundError('Weekly review');
    const proposal = row.decision.replace(PROPOSAL_PREFIX, '');
    const decision = choice === 'accept' ? `Accepted: ${proposal}` : `Kept the current version instead of: ${proposal}`;
    await tx
      .update(decisions)
      .set({ decision, decidedBy: actorLabel(ctx), decidedAt: ctx.now(), reason: note?.trim() ? note.trim().slice(0, 500) : row.reason })
      .where(eq(decisions.id, row.id));
    await resolveAttention(ctx, weeklyAttentionKey(week));
    await logActivity(ctx, {
      workflow: 'measurement',
      action: choice === 'accept' ? 'weekly_review.accepted' : 'weekly_review.kept',
      subjectType: 'decision',
      subjectId: row.id,
      summary: choice === 'accept' ? `Accepted the weekly experiment: ${proposal}` : `Kept the current version (${row.rollbackRef ?? 'none'}) instead of: ${proposal}`,
      detail: { week, rollbackRef: row.rollbackRef, costMinor: row.costMinor },
    });
  });
}
