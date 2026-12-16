/**
 * Controlled landing page tests (REQUIREMENTS X2, X4, release 04).
 *
 * - Baseline, smallest worthwhile improvement, sample size and duration are stored before
 *   launch; a test without them cannot start.
 * - Visitors are assigned 50/50 by a hash of the test and their visitor key (stable).
 * - Exposure is logged by the browser after the variant has rendered (see events.ts).
 * - `experiment.evaluate` stops exposure at the sample size or the duration, waits through
 *   the purchase window, compares paid conversion with a 95% interval and records the
 *   decision, the owner and the rollback version. Inconclusive → the original stays.
 * - Tracking loss (clicks arrive, pages send nothing) pauses the test.
 * - Nothing here touches a price or a budget: both arms share the page's offer version.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '@/db/client';
import { attributions, events, experiments, landingPageVersions, landingPages } from '@/db/schema';
import type { ExperimentResult } from '@/db/types';
import { BlockedError, ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { DAY, HOUR } from '@/lib/time';
import { actorLabel, enqueueJob, logActivity, requireRole, resolveAttention, upsertAttention, type Ctx } from '@/server/core';
import { trackingHealth } from './counts';
import { readOrders } from './external-reads';
import { publishLandingPageVersion } from './landing';
import { compareArms, sampleSizePerArm, verdictOf, type Verdict } from './stats';

export type Experiment = typeof experiments.$inferSelect;

const createSchema = z.object({
  landingPageId: z.string().min(1).max(64),
  name: z.string().trim().min(1, 'Name the test.').max(120),
  hypothesis: z.string().trim().max(600).default(''),
  controlVersionId: z.string().min(1).max(64).nullish(),
  variantVersionId: z.string().min(1).max(64),
  baselineRate: z.number().gt(0, 'The baseline conversion must be above 0%.').lt(1, 'The baseline conversion must be below 100%.'),
  minDetectableEffect: z.number().gt(0, 'The smallest improvement worth acting on must be above 0.').lt(1),
  sampleSizePerArm: z.number().int().min(10).max(10_000_000).nullish(),
  maxDurationDays: z.number().int().min(1, 'Run the test at least one day.').max(120),
  purchaseWindowDays: z.number().int().min(0).max(60).nullish(),
  trackingLossMinutes: z.number().int().min(15).max(7 * 24 * 60).nullish(),
});

export type CreateExperimentInput = z.input<typeof createSchema>;

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  throw new ValidationError(result.error.issues[0]?.message ?? 'Check the test settings.', { fieldErrors: z.flattenError(result.error).fieldErrors });
}

async function lockExperiment(tx: Tx, ctx: Ctx, id: string): Promise<Experiment> {
  const [row] = await tx
    .select()
    .from(experiments)
    .where(and(eq(experiments.id, id), eq(experiments.workspaceId, ctx.workspaceId)))
    .limit(1)
    .for('update');
  if (!row) throw new NotFoundError('Test');
  return row;
}

async function pageOf(tx: Tx, ctx: Ctx, landingPageId: string, opts: { lock?: boolean } = {}) {
  const query = tx
    .select()
    .from(landingPages)
    .where(and(eq(landingPages.id, landingPageId), eq(landingPages.workspaceId, ctx.workspaceId)))
    .limit(1);
  const [page] = opts.lock ? await query.for('update') : await query;
  if (!page) throw new NotFoundError('Landing page');
  return page;
}

async function versionsOf(tx: Tx, ctx: Ctx, ids: string[]) {
  return tx
    .select()
    .from(landingPageVersions)
    .where(and(eq(landingPageVersions.workspaceId, ctx.workspaceId), inArray(landingPageVersions.id, ids)));
}

/** Draft a page test with its stopping rule. Editors and owners; only an owner can start it. */
export async function createExperiment(ctx: Ctx, raw: CreateExperimentInput): Promise<Experiment> {
  requireRole(ctx, 'editor');
  const input = parse(createSchema, raw);
  return ctx.db(async (tx) => {
    const page = await pageOf(tx, ctx, input.landingPageId);
    const controlVersionId = input.controlVersionId ?? page.currentVersionId;
    if (!controlVersionId) throw new ValidationError('Publish the page first: the original version is the one visitors see now.');
    if (controlVersionId === input.variantVersionId) throw new ValidationError('Pick a variant that differs from the original.');
    const versions = await versionsOf(tx, ctx, [controlVersionId, input.variantVersionId]);
    if (versions.length !== 2 || versions.some((v) => v.landingPageId !== page.id)) {
      throw new ValidationError('Both versions must belong to this page.');
    }
    const sampleSize = input.sampleSizePerArm ?? sampleSizePerArm(input.baselineRate, input.minDetectableEffect);
    const [row] = await tx
      .insert(experiments)
      .values({
        id: newId('experiment'),
        workspaceId: ctx.workspaceId,
        landingPageId: page.id,
        name: input.name,
        hypothesis: input.hypothesis,
        controlVersionId,
        variantVersionId: input.variantVersionId,
        splitPercent: 50,
        baselineRate: input.baselineRate,
        minDetectableEffect: input.minDetectableEffect,
        sampleSizePerArm: sampleSize,
        maxDurationDays: input.maxDurationDays,
        purchaseWindowDays: input.purchaseWindowDays ?? ctx.workspace.settings.attributionWindowDays ?? 7,
        trackingLossMinutes: input.trackingLossMinutes ?? 120,
        status: 'draft',
        ownerUserId: actorLabel(ctx),
        createdAt: ctx.now(),
        updatedAt: ctx.now(),
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'experiment.created',
      subjectType: 'experiment',
      subjectId: row!.id,
      summary: `Drafted page test "${row!.name}": ${sampleSize} visitors per version, at most ${row!.maxDurationDays} days, then a ${row!.purchaseWindowDays}-day purchase window.`,
      detail: { baselineRate: row!.baselineRate, minDetectableEffect: row!.minDetectableEffect, sampleSizePerArm: sampleSize },
      productId: page.productId,
    });
    return row!;
  });
}

/** The stopping rule must be complete before launch (REQUIREMENTS X2). */
export function stoppingRuleProblems(exp: Pick<Experiment, 'baselineRate' | 'minDetectableEffect' | 'sampleSizePerArm' | 'maxDurationDays'>): string[] {
  const problems: string[] = [];
  if (!(exp.baselineRate > 0 && exp.baselineRate < 1)) problems.push('baseline conversion');
  if (!(exp.minDetectableEffect > 0)) problems.push('smallest improvement worth acting on');
  if (!(exp.sampleSizePerArm > 0)) problems.push('sample size');
  if (!(exp.maxDurationDays > 0)) problems.push('duration');
  return problems;
}

const EVALUATE_EVERY_MS = 6 * HOUR;

async function scheduleEvaluation(ctx: Ctx, exp: Experiment, runAt: Date): Promise<void> {
  await enqueueJob(ctx, {
    type: 'experiment.evaluate',
    taskKey: `experiment.evaluate:${exp.id}:${runAt.toISOString()}`,
    payload: { experimentId: exp.id },
    runAt,
    subject: { type: 'experiment', id: exp.id },
  });
}

/** Launch (or resume) a test. Owner only. */
export async function startExperiment(ctx: Ctx, id: string): Promise<Experiment> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const exp = await lockExperiment(tx, ctx, id);
    if (exp.status === 'running') return exp;
    if (exp.status !== 'draft' && exp.status !== 'paused') throw new ConflictError('This test has finished; draft a new one.');
    const problems = stoppingRuleProblems(exp);
    if (problems.length > 0) throw new BlockedError('not_approved', `Define the ${problems.join(', ')} before starting the test.`);

    // Lock the page so two tests started at once on it are checked one after the other.
    const page = await pageOf(tx, ctx, exp.landingPageId, { lock: true });
    if (page.status !== 'published') throw new BlockedError('held', 'The page is not live, so the test cannot run.');
    if (page.currentVersionId !== exp.controlVersionId) {
      throw new ConflictError('The page now shows a different version than this test\'s original. Draft a new test.');
    }
    const versions = await versionsOf(tx, ctx, [exp.controlVersionId, exp.variantVersionId]);
    for (const v of versions) {
      if (v.status === 'on_hold') throw new BlockedError('held', `Version ${v.label} is on hold.`);
      if (v.status !== 'approved') throw new BlockedError('not_approved', `Approve version ${v.label} for public use before testing it.`);
    }
    const [other] = await tx
      .select({ id: experiments.id })
      .from(experiments)
      .where(
        and(
          eq(experiments.workspaceId, ctx.workspaceId),
          eq(experiments.landingPageId, exp.landingPageId),
          inArray(experiments.status, ['running', 'waiting_window']),
        ),
      )
      .limit(1);
    if (other && other.id !== exp.id) throw new ConflictError('Another test is already running on this page.');

    const [after] = await tx
      .update(experiments)
      .set({ status: 'running', startedAt: exp.startedAt ?? ctx.now(), pauseReason: null, updatedAt: ctx.now() })
      .where(eq(experiments.id, exp.id))
      .returning();
    await scheduleEvaluation(ctx, after!, new Date(ctx.now().getTime() + EVALUATE_EVERY_MS));
    await resolveAttention(ctx, `experiment:${exp.id}:paused`);
    await logActivity(ctx, {
      workflow: 'measurement',
      action: exp.status === 'paused' ? 'experiment.resumed' : 'experiment.started',
      subjectType: 'experiment',
      subjectId: exp.id,
      summary: `${exp.status === 'paused' ? 'Resumed' : 'Started'} page test "${exp.name}" (50/50, stable assignment).`,
      productId: page.productId,
    });
    return after!;
  });
}

/** Pause a running test; visitors see the original meanwhile. Editors and owners. */
export async function pauseExperiment(ctx: Ctx, id: string, reason: string): Promise<Experiment> {
  requireRole(ctx, 'editor');
  return ctx.db(async (tx) => {
    const exp = await lockExperiment(tx, ctx, id);
    if (exp.status !== 'running') return exp;
    const [after] = await tx
      .update(experiments)
      .set({ status: 'paused', pauseReason: reason.slice(0, 300), updatedAt: ctx.now() })
      .where(eq(experiments.id, exp.id))
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'experiment.paused',
      subjectType: 'experiment',
      subjectId: exp.id,
      summary: `Paused page test "${exp.name}": ${reason}`,
    });
    return after!;
  });
}

export interface ArmStats {
  exposures: number;
  orders: number;
  refunds: number;
  pageErrors: number;
}

/** Exposed sessions, paid orders, refunds and page errors per arm. */
export async function experimentCounts(ctx: Ctx, exp: Experiment): Promise<{ control: ArmStats; variant: ArmStats }> {
  return ctx.db(async (tx) => {
    const exposures = await tx
      .select({ versionId: events.variantVersionId, sessionId: events.sessionId, type: events.type })
      .from(events)
      .where(and(eq(events.workspaceId, ctx.workspaceId), eq(events.experimentId, exp.id), inArray(events.type, ['exposure', 'page_error'])));
    const credited = await tx
      .select({ orderId: attributions.orderId, versionId: attributions.variantVersionId })
      .from(attributions)
      .where(and(eq(attributions.workspaceId, ctx.workspaceId), eq(attributions.experimentId, exp.id)));
    const orderRows = await readOrders(
      tx,
      ctx.workspaceId,
      credited.map((c) => c.orderId),
    );
    const paid = new Map(orderRows.filter((o) => o.paidAt).map((o) => [o.id, o]));
    const arm = (versionId: string): ArmStats => {
      const sessions = new Set(exposures.filter((e) => e.type === 'exposure' && e.versionId === versionId).map((e) => e.sessionId));
      const armOrders = credited.filter((c) => c.versionId === versionId && paid.has(c.orderId));
      return {
        exposures: sessions.size,
        orders: armOrders.length,
        refunds: armOrders.filter((c) => (paid.get(c.orderId)?.refundedMinor ?? 0) > 0).length,
        pageErrors: exposures.filter((e) => e.type === 'page_error' && e.versionId === versionId).length,
      };
    };
    return { control: arm(exp.controlVersionId), variant: arm(exp.variantVersionId) };
  });
}

export function buildResult(counts: { control: ArmStats; variant: ArmStats }, now: Date): ExperimentResult & { verdict: Verdict } {
  const cmp = compareArms(counts.control, counts.variant);
  return {
    control: { exposures: counts.control.exposures, orders: counts.control.orders, rate: cmp.controlRate },
    variant: { exposures: counts.variant.exposures, orders: counts.variant.orders, rate: cmp.variantRate },
    absoluteDiff: cmp.absoluteDiff,
    ci95: cmp.ci95,
    pValue: cmp.pValue,
    refunds: { control: counts.control.refunds, variant: counts.variant.refunds },
    pageErrors: { control: counts.control.pageErrors, variant: counts.variant.pageErrors },
    computedAt: now.toISOString(),
    verdict: verdictOf(cmp),
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export interface EvaluateOutcome {
  experiment: Experiment;
  /** True while the test still needs another look later. */
  pending: boolean;
  nextRunAt: Date | null;
}

/**
 * One evaluation step (the `experiment.evaluate` job). Running → (sample size or duration
 * reached) waiting_window → (purchase window over) decided or ready_to_decide.
 */
export async function evaluateExperiment(ctx: Ctx, id: string): Promise<EvaluateOutcome> {
  const now = ctx.now();
  const exp0 = await ctx.db(async (tx) => lockExperiment(tx, ctx, id));
  const page = await ctx.db((tx) => pageOf(tx, ctx, exp0.landingPageId));

  if (exp0.status === 'running') {
    const health = await trackingHealth(ctx, { quietMinutes: exp0.trackingLossMinutes, landingPageId: exp0.landingPageId });
    if (health.quiet) {
      const paused = await pauseExperiment(ctx, id, `Tracking loss: clicks arrived but the page sent no events for ${exp0.trackingLossMinutes} minutes.`);
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'tracking_loss',
        title: `Page test "${exp0.name}" paused: tracking stopped`,
        body: 'Clicks keep arriving but the page sent no events, so exposures and results cannot be trusted. Check the page loads and its consent notice, then resume the test.',
        actionLabel: 'Open the test',
        actionHref: '/app/experiments',
        dedupeKey: `experiment:${id}:paused`,
        subjectType: 'experiment',
        subjectId: id,
        productId: page.productId,
      });
      return { experiment: paused, pending: false, nextRunAt: null };
    }
    const counts = await experimentCounts(ctx, exp0);
    const enough = counts.control.exposures >= exp0.sampleSizePerArm && counts.variant.exposures >= exp0.sampleSizePerArm;
    const started = exp0.startedAt ?? now;
    const outOfTime = now.getTime() >= started.getTime() + exp0.maxDurationDays * DAY;
    if (!enough && !outOfTime) {
      return { experiment: exp0, pending: true, nextRunAt: new Date(now.getTime() + EVALUATE_EVERY_MS) };
    }
    const exp1 = await ctx.db(async (tx) => {
      const [after] = await tx
        .update(experiments)
        .set({ status: 'waiting_window', exposureEndedAt: now, updatedAt: now })
        .where(and(eq(experiments.id, id), eq(experiments.workspaceId, ctx.workspaceId), eq(experiments.status, 'running')))
        .returning();
      if (after) {
        await logActivity(ctx, {
          workflow: 'measurement',
          action: 'experiment.exposure_ended',
          subjectType: 'experiment',
          subjectId: id,
          summary: `Page test "${exp0.name}" stopped assigning visitors (${enough ? 'sample size reached' : 'duration reached'}); waiting ${exp0.purchaseWindowDays} days for purchases.`,
          detail: { control: counts.control, variant: counts.variant },
          productId: page.productId,
        });
      }
      return after ?? exp0;
    });
    return { experiment: exp1, pending: true, nextRunAt: new Date(now.getTime() + exp1.purchaseWindowDays * DAY) };
  }

  if (exp0.status === 'waiting_window') {
    const windowEnd = (exp0.exposureEndedAt ?? now).getTime() + exp0.purchaseWindowDays * DAY;
    if (now.getTime() < windowEnd) return { experiment: exp0, pending: true, nextRunAt: new Date(windowEnd) };
    const counts = await experimentCounts(ctx, exp0);
    const { verdict, ...result } = buildResult(counts, now);
    const variantRiskier = counts.variant.refunds > counts.control.refunds || counts.variant.pageErrors > counts.control.pageErrors;
    const summary = `Paid conversion ${pct(result.control.rate)} (original) vs ${pct(result.variant.rate)} (variant); difference ${pct(result.absoluteDiff)}, 95% interval ${pct(result.ci95[0])} to ${pct(result.ci95[1])}.`;

    const exp1 = await ctx.db(async (tx) => {
      const decided = verdict !== 'variant_better';
      const note =
        verdict === 'variant_better'
          ? `${summary} The variant did better. The owner decides whether to publish it.${variantRiskier ? ' Note: the variant also had more refunds or page errors.' : ''}`
          : verdict === 'variant_worse'
            ? `${summary} The variant did worse. The original stays.`
            : `${summary} Inconclusive: the interval includes no difference. The original stays.`;
      const [after] = await tx
        .update(experiments)
        .set({
          status: decided ? 'decided' : 'ready_to_decide',
          result,
          decision: verdict === 'variant_worse' ? 'keep_original' : verdict === 'inconclusive' ? 'inconclusive' : null,
          decisionNote: note,
          decidedBy: decided ? 'system' : null,
          decidedAt: decided ? now : null,
          rollbackVersionId: exp0.controlVersionId,
          updatedAt: now,
        })
        .where(and(eq(experiments.id, id), eq(experiments.workspaceId, ctx.workspaceId), eq(experiments.status, 'waiting_window')))
        .returning();
      if (!after) return exp0;
      await logActivity(ctx, {
        workflow: 'measurement',
        action: decided ? 'experiment.decided' : 'experiment.ready',
        subjectType: 'experiment',
        subjectId: id,
        summary: `Page test "${exp0.name}": ${note}`,
        detail: { result, verdict },
        productId: page.productId,
      });
      await upsertAttention(ctx, {
        kind: decided ? 'done' : 'review',
        code: decided ? 'experiment_decided' : 'experiment_ready',
        title: decided ? `Page test "${exp0.name}" finished: original kept` : `Page test "${exp0.name}": the variant did better`,
        body: note,
        actionLabel: decided ? 'See the result' : 'Review the result',
        actionHref: '/app/experiments',
        dedupeKey: `experiment:${id}:result`,
        subjectType: 'experiment',
        subjectId: id,
        productId: page.productId,
      });
      return after;
    });
    return { experiment: exp1, pending: false, nextRunAt: null };
  }

  return { experiment: exp0, pending: false, nextRunAt: null };
}

/**
 * The owner's decision on a finished test. Shipping publishes the variant (the original
 * becomes the rollback version); keeping leaves the page as it is. Owner only.
 */
export async function decideExperiment(ctx: Ctx, id: string, decision: 'ship_variant' | 'keep_original', note?: string): Promise<Experiment> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const exp = await lockExperiment(tx, ctx, id);
    if (exp.status !== 'ready_to_decide' && exp.status !== 'decided') throw new ConflictError('The test has no result to decide on yet.');
    if (exp.status === 'decided' && exp.decision === 'ship_variant') return exp;
    if (decision === 'ship_variant') {
      await publishLandingPageVersion(ctx, exp.variantVersionId, { reason: `Shipped from page test "${exp.name}".`, allowDuringTest: true });
    }
    const [after] = await tx
      .update(experiments)
      .set({
        status: 'decided',
        decision,
        decisionNote: [exp.decisionNote, note?.trim()].filter(Boolean).join(' Owner: '),
        decidedBy: actorLabel(ctx),
        decidedAt: ctx.now(),
        rollbackVersionId: exp.controlVersionId,
        updatedAt: ctx.now(),
      })
      .where(eq(experiments.id, exp.id))
      .returning();
    await resolveAttention(ctx, `experiment:${id}:result`);
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'experiment.decided',
      subjectType: 'experiment',
      subjectId: id,
      summary:
        decision === 'ship_variant'
          ? `Owner shipped the variant of "${exp.name}". Rollback version: the original.`
          : `Owner kept the original page after "${exp.name}".`,
      detail: { decision, rollbackVersionId: exp.controlVersionId },
    });
    return after!;
  });
}

/** Undo a shipped variant: the original version is served again. Owner only. */
export async function rollbackExperiment(ctx: Ctx, id: string): Promise<Experiment> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const exp = await lockExperiment(tx, ctx, id);
    if (exp.status !== 'decided' || exp.decision !== 'ship_variant' || !exp.rollbackVersionId) {
      throw new ConflictError('Only a shipped variant can be rolled back.');
    }
    await publishLandingPageVersion(ctx, exp.rollbackVersionId, { reason: `Rolled back page test "${exp.name}".`, allowDuringTest: true });
    const [after] = await tx
      .update(experiments)
      .set({ status: 'rolled_back', updatedAt: ctx.now() })
      .where(eq(experiments.id, exp.id))
      .returning();
    await logActivity(ctx, {
      workflow: 'measurement',
      action: 'experiment.rolled_back',
      subjectType: 'experiment',
      subjectId: id,
      summary: `Rolled back the shipped variant of "${exp.name}"; the original page is live again.`,
      detail: { restoredVersionId: exp.rollbackVersionId },
    });
    return after!;
  });
}

export async function listExperiments(ctx: Ctx, filters: { landingPageId?: string } = {}): Promise<Experiment[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) =>
    tx
      .select()
      .from(experiments)
      .where(
        and(eq(experiments.workspaceId, ctx.workspaceId), ...(filters.landingPageId ? [eq(experiments.landingPageId, filters.landingPageId)] : [])),
      )
      .orderBy(desc(experiments.createdAt)),
  );
}

export async function getExperiment(ctx: Ctx, id: string): Promise<Experiment | null> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(experiments)
      .where(and(eq(experiments.id, id), eq(experiments.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return row ?? null;
}

/** Schedule the next look (used by the job handler). */
export async function scheduleNextEvaluation(ctx: Ctx, outcome: EvaluateOutcome): Promise<void> {
  if (outcome.pending && outcome.nextRunAt) await scheduleEvaluation(ctx, outcome.experiment, outcome.nextRunAt);
}
