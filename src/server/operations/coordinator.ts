/**
 * The coordinator (REQUIREMENTS W1): one `campaign.build_preview` job is one tick. A tick runs
 * the specialist steps in order until one has to wait for a job of its own, then queues the
 * next tick and ends. Nothing is held open while the specialists work, and a restart loses
 * nothing: the run's state is in `preview_runs`, the work is in the queue.
 *
 * The coordinator decides nothing with a model. Its only model call is the plan text
 * ('operations.plan'); every action is taken by code.
 */
import { errorMessage, isAppError } from '@/lib/errors';
import { logActivity, upsertAttention, type Ctx, type Job, type JobOutcome } from '@/server/core';
import { claimTick, loadRun, PREVIEW_RUN_SUBJECT, queueTick, saveRun } from './runs';
import { creativeStep, distributionStep, measurementStep, planStep, researchStep, type StepContext, type StepOutcome } from './steps';
import { STEP_LABEL, type PreviewRunRow, type PreviewStepKey, type PreviewStepRecord } from './types';

/** A run that needs more ticks than this is stuck; it stops and tells the owner. */
export const MAX_TICKS = 400;

const STEP_FN: Record<PreviewStepKey, (sc: StepContext) => Promise<StepOutcome>> = {
  research: researchStep,
  plan: planStep,
  creative: creativeStep,
  distribution: distributionStep,
  measurement: measurementStep,
};

export function previewAttentionKey(runId: string): string {
  return `preview:${runId}`;
}

function replaceStep(steps: PreviewStepRecord[], record: PreviewStepRecord): PreviewStepRecord[] {
  return steps.map((s) => (s.key === record.key ? record : s));
}

/** Record one step's new state with its trail entry, in one transaction. */
async function recordStep(ctx: Ctx, runId: string, record: PreviewStepRecord, patch: Partial<PreviewRunRow> = {}): Promise<PreviewRunRow> {
  return ctx.db(async () => {
    const run = (await loadRun(ctx, runId, { forUpdate: true }))!;
    const saved = await saveRun(ctx, runId, { ...patch, steps: replaceStep(run.steps, record), currentStep: record.key });
    if (record.state === 'done' || record.state === 'held' || record.state === 'failed') {
      await logActivity(ctx, {
        workflow: 'coordinator',
        action: `preview.step_${record.state}`,
        subjectType: PREVIEW_RUN_SUBJECT,
        subjectId: runId,
        productId: saved.productId,
        campaignId: saved.campaignId,
        summary: `${STEP_LABEL[record.key]}: ${record.state === 'held' ? `held. ${record.reasons.map((r) => r.message).join(' ')}` : record.summary}`,
        detail: { step: record.key, state: record.state, reasons: record.reasons.map((r) => r.code) },
      });
    }
    return saved;
  });
}

async function finishRun(ctx: Ctx, run: PreviewRunRow): Promise<void> {
  const held = run.steps.filter((s) => s.state === 'held');
  const campaign = typeof run.steps.find((s) => s.key === 'creative')?.output.campaignCode === 'string' ? String(run.steps.find((s) => s.key === 'creative')!.output.campaignCode) : null;
  await ctx.db(async () => {
    await saveRun(ctx, run.id, { status: 'ready', currentStep: null, finishedAt: ctx.now(), stopReason: null });
    const reasons = [...new Set(held.flatMap((s) => s.reasons.map((r) => r.message)))];
    await upsertAttention(ctx, {
      kind: held.length > 0 ? 'held' : 'review',
      code: held.length > 0 ? 'preview_held' : 'preview_ready',
      title: held.length > 0 ? `Campaign preview${campaign ? ` ${campaign}` : ''}: ${held.length} ${held.length === 1 ? 'step' : 'steps'} held` : `Campaign preview${campaign ? ` ${campaign}` : ''} is ready`,
      body:
        held.length > 0
          ? `The drafts are ready. On hold: ${reasons.slice(0, 2).join(' ')}`
          : 'A product tour and a worked example are drafted. Review them before paying for a render.',
      actionLabel: 'Open preview',
      actionHref: `/app/preview/${run.id}`,
      dedupeKey: previewAttentionKey(run.id),
      subjectType: PREVIEW_RUN_SUBJECT,
      subjectId: run.id,
      campaignId: run.campaignId,
      productId: run.productId,
    });
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'preview.ready',
      subjectType: PREVIEW_RUN_SUBJECT,
      subjectId: run.id,
      productId: run.productId,
      campaignId: run.campaignId,
      summary:
        held.length > 0
          ? `Campaign preview finished with ${held.length} held ${held.length === 1 ? 'step' : 'steps'}. Nothing was published, priced or rendered.`
          : 'Campaign preview finished. Nothing was published, priced or rendered.',
      detail: { held: held.map((s) => s.key) },
    });
  });
}

async function stopRun(ctx: Ctx, runId: string, record: PreviewStepRecord, status: 'held' | 'failed' | 'cancelled', reason: string): Promise<void> {
  await ctx.db(async () => {
    const run = await recordStep(ctx, runId, record, { status, stopReason: reason, finishedAt: status === 'held' ? null : ctx.now() });
    await upsertAttention(ctx, {
      kind: 'held',
      code: 'preview_stopped',
      title: `Campaign preview stopped at ${STEP_LABEL[record.key].toLowerCase()}`,
      body: reason,
      actionLabel: 'Open preview',
      actionHref: `/app/preview/${runId}`,
      dedupeKey: previewAttentionKey(runId),
      subjectType: PREVIEW_RUN_SUBJECT,
      subjectId: runId,
      campaignId: run.campaignId,
      productId: run.productId,
    });
  });
}

/**
 * One coordinator tick. Only the run's latest tick acts; an older one (a duplicate or a
 * leftover) ends without doing anything.
 */
export async function advancePreviewRun(ctx: Ctx, job: Job, opts: { signal?: AbortSignal } = {}): Promise<JobOutcome> {
  const runId = typeof job.payload.runId === 'string' ? job.payload.runId : null;
  if (!runId) return { status: 'failed', error: 'The job names no preview run.' };
  let run = await loadRun(ctx, runId);
  if (!run) return { status: 'failed', error: 'The preview run no longer exists.' };
  if (run.lastJobId !== job.id) return { status: 'succeeded', result: { skipped: 'not the latest tick' } };
  if (run.status === 'ready' || run.status === 'failed' || run.status === 'cancelled') return { status: 'succeeded', result: { skipped: run.status } };
  // Claim the tick atomically: a second delivery of the same claim (the queue is at-least-once)
  // ends here instead of creating a second presenter, campaign and pair of paid drafts. A
  // redelivery after a lost lease carries a new lease and takes over; the first delivery is
  // aborted at its next checkpoint, and the creative step re-checks under the run's row lock.
  const claimed = await claimTick(ctx, runId, job.id, job.lockedBy ?? `${job.id}#${job.attempts}`);
  if (!claimed) return { status: 'succeeded', result: { skipped: 'this tick is already being worked on' } };
  run = claimed;
  if (run.tick > MAX_TICKS) {
    const current = run.steps.find((s) => s.state === 'running' || s.state === 'todo') ?? run.steps[0]!;
    const reason = 'The preview waited too long for its steps. Check the activity log, then resume it.';
    await stopRun(ctx, run.id, { ...current, state: 'failed', reasons: [{ code: 'timeout', message: reason, blocking: true }] }, 'failed', reason);
    return { status: 'succeeded', result: { stopped: 'timeout' } };
  }
  if (run.status !== 'running') run = await saveRun(ctx, run.id, { status: 'running' });

  for (;;) {
    const record = run.steps.find((s) => s.state === 'todo' || s.state === 'running');
    if (!record) {
      await finishRun(ctx, run);
      return { status: 'succeeded', result: { finished: true } };
    }
    const started: PreviewStepRecord = record.state === 'todo' ? { ...record, state: 'running', startedAt: ctx.now().toISOString() } : record;
    let outcome: StepOutcome;
    try {
      outcome = await STEP_FN[record.key]({ ctx, run, record: started, jobId: job.id, signal: opts.signal });
    } catch (error) {
      // A business stop (paused, forbidden, invalid) is reported on the step; anything else retries.
      if (isAppError(error) && error.status < 500) {
        outcome = {
          kind: 'stop',
          record: { ...started, state: 'held', summary: error.message, reasons: [{ code: error.code, message: error.message, blocking: true }], finishedAt: ctx.now().toISOString() },
          runStatus: error.code === 'paused' ? 'cancelled' : 'held',
          reason: error.message,
        };
      } else if (job.attempts >= job.maxAttempts) {
        const reason = `${STEP_LABEL[record.key]} failed: ${errorMessage(error)}`;
        await stopRun(ctx, run.id, { ...started, state: 'failed', summary: reason, reasons: [{ code: 'error', message: reason, blocking: true }], finishedAt: ctx.now().toISOString() }, 'failed', reason);
        return { status: 'failed', error: reason };
      } else {
        throw error;
      }
    }

    if (outcome.kind === 'stop') {
      await stopRun(ctx, run.id, outcome.record, outcome.runStatus, outcome.reason);
      return { status: 'succeeded', result: { stopped: outcome.runStatus, step: record.key } };
    }
    if (outcome.kind === 'wait') {
      await ctx.db(async () => {
        const saved = await recordStep(ctx, run!.id, outcome.record);
        await queueTick(ctx, saved, { runAt: outcome.runAt });
      });
      return { status: 'succeeded', result: { waiting: record.key } };
    }
    run = await recordStep(ctx, run.id, outcome.record);
  }
}
