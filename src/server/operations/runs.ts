/**
 * "Build campaign preview" runs (REQUIREMENTS S4, W1, release 01). A run is created by
 * `startCampaignPreview` and moved forward by `campaign.build_preview` jobs: each job is one
 * coordinator tick that advances the specialist steps, waits on the jobs they queue, and
 * queues the next tick. Preview only: a run never publishes, changes a price or starts a render.
 */
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { previewRuns } from '@/db/schema';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { randomToken } from '@/lib/ids';
import { actorLabel, assertNotPaused, enqueueJob, getJob, logActivity, requireRole, retryJob, type Ctx, type Job } from '@/server/core';
import { getCampaign, getPresenterVersion } from '@/server/creative';
import { getOfferVersion, getProduct } from '@/server/evidence';
import { PREVIEW_STEPS, type PreviewPlan, type PreviewRunRow, type PreviewRunView, type PreviewStepRecord, type StartPreviewInput } from './types';

export const PREVIEW_RUN_SUBJECT = 'preview_run';
const TEMPLATES = ['organizer', 'explainer', 'skeptic'] as const;
/** Ticks run after the jobs of the same moment: a step's own jobs always go first. */
const TICK_PRIORITY = -1;

const startSchema = z.object({
  productId: z.string().trim().min(1).max(64),
  offerVersionId: z.string({ error: 'Choose the offer version.' }).trim().min(1, 'Choose the offer version.').max(64),
  presenterChoice: z
    .string({ error: 'Choose a presenter.' })
    .trim()
    .min(1, 'Choose a presenter.')
    .max(80)
    .refine(
      (v) => v === 'propose' || (v.startsWith('template:') && (TEMPLATES as readonly string[]).includes(v.slice(9))) || /^[a-z]+_[a-z0-9]{6,40}$/.test(v),
      'Choose a presenter.',
    ),
  primaryOutcome: z.enum(['sales', 'subscriptions', 'leads', 'traffic', 'awareness'], { error: 'Choose the primary goal.' }),
  budgetCapMinor: z.number().int().min(0).max(100_000_000).nullish(),
  name: z.string().trim().max(120).nullish(),
});

export function newRunId(): string {
  return `prun_${randomToken(16)}`;
}

export function initialSteps(): PreviewStepRecord[] {
  return PREVIEW_STEPS.map((s) => ({ key: s.key, state: 'todo', summary: '', reasons: [], output: {}, jobIds: [], startedAt: null, finishedAt: null }));
}

/**
 * Start a campaign preview: record the run and queue the coordinator. Editors and owners.
 * Nothing is published, no price changes and no render is paid for (REQUIREMENTS S4).
 */
export async function startCampaignPreview(ctx: Ctx, raw: StartPreviewInput): Promise<PreviewRunRow> {
  requireRole(ctx, 'editor');
  const parsed = startSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the preview details.', {
      fieldErrors: z.flattenError(parsed.error).fieldErrors,
    });
  }
  const input = parsed.data;
  await assertNotPaused(ctx, 'marketing');
  const product = await getProduct(ctx, input.productId);
  if (!product) throw new NotFoundError('Product');
  const offer = await getOfferVersion(ctx, input.offerVersionId);
  if (!offer || offer.productId !== product.id) {
    throw new ValidationError('Choose an offer version of this product.', { fieldErrors: { offerVersionId: ['Choose an offer version of this product.'] } });
  }
  if (input.presenterChoice !== 'propose' && !input.presenterChoice.startsWith('template:')) {
    const pv = await getPresenterVersion(ctx, input.presenterChoice);
    if (!pv || pv.version.status === 'retired') {
      throw new ValidationError('Choose a presenter.', { fieldErrors: { presenter: ['Choose a current presenter or a template.'] } });
    }
  }

  return ctx.db(async (tx) => {
    // A double click or a retried form post must not build a second campaign (and pay for a
    // second pair of drafts): the same choices while a run is still queued or running return
    // that run. Serialized per product so two simultaneous submissions see each other.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`operations:preview-start:${ctx.workspaceId}:${product.id}`}, 0))`);
    const [same] = await tx
      .select()
      .from(previewRuns)
      .where(
        and(
          eq(previewRuns.workspaceId, ctx.workspaceId),
          eq(previewRuns.productId, product.id),
          eq(previewRuns.offerVersionId, offer.id),
          eq(previewRuns.presenterChoice, input.presenterChoice),
          eq(previewRuns.primaryOutcome, input.primaryOutcome),
          input.budgetCapMinor == null ? isNull(previewRuns.budgetCapMinor) : eq(previewRuns.budgetCapMinor, input.budgetCapMinor),
          input.name ? eq(previewRuns.name, input.name) : isNull(previewRuns.name),
          inArray(previewRuns.status, ['queued', 'running']),
        ),
      )
      .orderBy(desc(previewRuns.createdAt))
      .limit(1);
    if (same) return same;

    const now = ctx.now();
    const id = newRunId();
    const [run] = await tx
      .insert(previewRuns)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        productId: product.id,
        offerVersionId: offer.id,
        presenterChoice: input.presenterChoice,
        primaryOutcome: input.primaryOutcome,
        budgetCapMinor: input.budgetCapMinor ?? null,
        name: input.name || null,
        status: 'queued',
        steps: initialSteps(),
        tick: 0,
        isDemo: ctx.workspace.isDemo,
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'preview.started',
      subjectType: PREVIEW_RUN_SUBJECT,
      subjectId: id,
      productId: product.id,
      summary: `Started a campaign preview for ${product.name}. Preview only: nothing is published, no price changes and no render is paid for.`,
      detail: { offerVersionId: offer.id, presenterChoice: input.presenterChoice, primaryOutcome: input.primaryOutcome, budgetCapMinor: input.budgetCapMinor ?? null },
    });
    return queueTick(ctx, run!);
  });
}

/**
 * Queue the next coordinator tick of a run (inside the caller's transaction). Each tick has its
 * own task key, so a retried tick never queues the same next tick twice.
 */
export async function queueTick(ctx: Ctx, run: PreviewRunRow, opts: { runAt?: Date; status?: PreviewRunRow['status'] } = {}): Promise<PreviewRunRow> {
  return ctx.db(async (tx) => {
    const next = run.tick + 1;
    const { job } = await enqueueJob(ctx, {
      type: 'campaign.build_preview',
      taskKey: `preview:${run.id}:${next}`,
      payload: { runId: run.id, productId: run.productId, ...(run.campaignId ? { campaignId: run.campaignId } : {}) },
      subject: { type: PREVIEW_RUN_SUBJECT, id: run.id },
      priority: TICK_PRIORITY,
      runAt: opts.runAt,
      maxAttempts: 3,
    });
    const [saved] = await tx
      .update(previewRuns)
      .set({ tick: next, lastJobId: job.id, updatedAt: ctx.now(), ...(opts.status ? { status: opts.status } : {}) })
      .where(and(eq(previewRuns.workspaceId, ctx.workspaceId), eq(previewRuns.id, run.id)))
      .returning();
    return saved!;
  });
}

/**
 * Take the run for one delivery of its latest tick. `claim` names the delivery (the job's
 * lease). Returns the run when this delivery may act; null when the tick is not the latest or
 * the same delivery already took it (an at-least-once queue can hand over a job twice).
 */
export async function claimTick(ctx: Ctx, runId: string, jobId: string, claim: string): Promise<PreviewRunRow | null> {
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(previewRuns)
      .set({ tickClaim: claim, updatedAt: ctx.now() })
      .where(
        and(
          eq(previewRuns.workspaceId, ctx.workspaceId),
          eq(previewRuns.id, runId),
          eq(previewRuns.lastJobId, jobId),
          or(isNull(previewRuns.tickClaim), ne(previewRuns.tickClaim, claim)),
        ),
      )
      .returning();
    return row ?? null;
  });
}

/** The run row, or null when it is not in this workspace. */
export async function loadRun(ctx: Ctx, runId: string, opts: { forUpdate?: boolean } = {}): Promise<PreviewRunRow | null> {
  return ctx.db(async (tx) => {
    const query = tx
      .select()
      .from(previewRuns)
      .where(and(eq(previewRuns.workspaceId, ctx.workspaceId), eq(previewRuns.id, runId)))
      .limit(1);
    const rows = opts.forUpdate ? await query.for('update') : await query;
    return rows[0] ?? null;
  });
}

export async function saveRun(ctx: Ctx, runId: string, patch: Partial<typeof previewRuns.$inferInsert>): Promise<PreviewRunRow> {
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(previewRuns)
      .set({ ...patch, updatedAt: ctx.now() })
      .where(and(eq(previewRuns.workspaceId, ctx.workspaceId), eq(previewRuns.id, runId)))
      .returning();
    if (!row) throw new NotFoundError('Campaign preview');
    return row;
  });
}

function isWaiting(job: Job | null): boolean {
  return job !== null && (job.status === 'queued' || job.status === 'running');
}

/** How a stored run reads to a person, including a coordinator job cancelled by a pause. */
async function viewOf(ctx: Ctx, run: PreviewRunRow): Promise<PreviewRunView> {
  const last = run.lastJobId ? await getJob(ctx, run.lastJobId) : null;
  const inProgress = isWaiting(last) && run.status !== 'ready' && run.status !== 'failed';
  let status = run.status;
  let stopReason = run.stopReason;
  // A pause cancels the queued tick; the run itself still says "running". Say what happened.
  if ((status === 'running' || status === 'queued') && last && (last.status === 'cancelled' || last.status === 'failed')) {
    status = last.status === 'cancelled' ? 'cancelled' : 'failed';
    stopReason =
      last.status === 'cancelled'
        ? 'The preview stopped because marketing work was paused. Resume it when work may continue.'
        : `The coordinator stopped: ${last.error ?? 'it failed.'}`;
  }
  const product = await getProduct(ctx, run.productId);
  const campaign = run.campaignId ? await getCampaign(ctx, run.campaignId) : null;
  const byKey = new Map(PREVIEW_STEPS.map((s) => [s.key, s]));
  return {
    id: run.id,
    status,
    productId: run.productId,
    productName: product?.name ?? null,
    offerVersionId: run.offerVersionId,
    campaignId: run.campaignId,
    campaignCode: campaign?.code ?? null,
    presenterChoice: run.presenterChoice,
    primaryOutcome: run.primaryOutcome,
    budgetCapMinor: run.budgetCapMinor,
    name: run.name,
    currentStep: (run.currentStep as PreviewRunView['currentStep']) ?? null,
    steps: run.steps.map((s) => ({ ...s, label: byKey.get(s.key)?.label ?? s.key, does: byKey.get(s.key)?.does ?? '' })),
    plan: (run.plan as PreviewPlan | null) ?? null,
    stopReason,
    canResume: !inProgress && (status === 'held' || status === 'cancelled' || status === 'failed'),
    inProgress,
    isDemo: run.isDemo,
    createdBy: run.createdBy,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
  };
}

/** One preview run with its steps, for the progress page. Null when it is not in this workspace. */
export async function getPreviewRun(ctx: Ctx, runId: string): Promise<PreviewRunView | null> {
  requireRole(ctx, 'viewer');
  const run = await loadRun(ctx, runId);
  return run ? viewOf(ctx, run) : null;
}

/** Recent preview runs, newest first. */
export async function listPreviewRuns(ctx: Ctx, opts: { limit?: number; productId?: string } = {}): Promise<PreviewRunView[]> {
  requireRole(ctx, 'viewer');
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? 20)), 100);
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(previewRuns)
      .where(and(eq(previewRuns.workspaceId, ctx.workspaceId), ...(opts.productId ? [eq(previewRuns.productId, opts.productId)] : [])))
      .orderBy(desc(previewRuns.createdAt), desc(previewRuns.id))
      .limit(limit),
  );
  const out: PreviewRunView[] = [];
  for (const row of rows) out.push(await viewOf(ctx, row));
  return out;
}

/**
 * Pick a stopped run up again after the owner dealt with the reason (or resumed after a pause).
 * Finished steps stay finished; the stopped step runs again. Editors and owners.
 */
export async function resumePreviewRun(ctx: Ctx, runId: string): Promise<PreviewRunRow> {
  requireRole(ctx, 'editor');
  await assertNotPaused(ctx, 'marketing');
  const view = await getPreviewRun(ctx, runId);
  if (!view) throw new NotFoundError('Campaign preview');
  if (!view.canResume) {
    throw new ValidationError(view.inProgress ? 'This preview is still running.' : 'This preview has finished. Start a new one to try again.');
  }
  return ctx.db(async () => {
    const run = await loadRun(ctx, runId, { forUpdate: true });
    if (!run) throw new NotFoundError('Campaign preview');
    const steps: PreviewStepRecord[] = [];
    for (const s of run.steps) {
      const stopped = s.state === 'failed' || s.state === 'running' || (s.state === 'held' && s.reasons.some((r) => r.blocking));
      if (!stopped) {
        steps.push(s);
        continue;
      }
      // The step's own jobs that were cancelled (a pause), held or failed are queued again.
      for (const jobId of s.jobIds) {
        const job = await getJob(ctx, jobId);
        if (job && (job.status === 'cancelled' || job.status === 'failed' || job.status === 'held')) await retryJob(ctx, job.id);
      }
      steps.push({ ...s, state: s.jobIds.length > 0 ? 'running' : 'todo', reasons: [], summary: '', finishedAt: null });
    }
    const saved = await saveRun(ctx, run.id, { steps, status: 'running', stopReason: null, finishedAt: null });
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'preview.resumed',
      subjectType: PREVIEW_RUN_SUBJECT,
      subjectId: run.id,
      productId: run.productId,
      campaignId: run.campaignId,
      summary: 'Resumed the campaign preview.',
    });
    return queueTick(ctx, saved, { status: 'running' });
  });
}
