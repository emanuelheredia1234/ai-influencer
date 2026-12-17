/** Job handlers owned by the creative domain. Called once at boot by src/server/register.ts. */
import { and, eq, inArray } from 'drizzle-orm';
import { scriptRevisions } from '@/db/schema';
import { errorMessage, isAppError } from '@/lib/errors';
import { enqueueJob, registerJobEndedHook, registerJobHandler, type Ctx, type Job, type JobOutcome } from '@/server/core';
import { onOfferChanged, onPriceConflict, type OfferChange } from '@/server/evidence';
import { runExportBuild } from './exports';
import { onPresenterGenerationJobEnded, runPresenterGenerationJob } from './presenter-generations';
import { runPresenterUsageJob } from './presenter-usage';
import { runQualityCheck } from './quality';
import { closeRenderOfEndedJob, runRenderJob, withdrawStaleRenders } from './renders';
import { draftScript, followOfferVersion, regenerateDraft } from './scripts';
import { SUBJECT } from './types';

const str = (job: Job, key: string): string | null => (typeof job.payload[key] === 'string' ? (job.payload[key] as string) : null);

/** Business stops end the job as held (a person must act); other errors retry. */
function outcomeOf(error: unknown): JobOutcome {
  if (isAppError(error) && error.status >= 400 && error.status < 500) {
    return error.code === 'not_found' || error.code === 'invalid' ? { status: 'failed', error: error.message } : { status: 'held', reason: error.message };
  }
  throw error;
}

/**
 * After an offer change (REQUIREMENTS E4, release 01 exit): queue a regeneration of every
 * creative whose script revision depended on a changed field. Regeneration writes a draft and
 * never starts a render.
 */
export async function queueRegenerations(ctx: Ctx, change: OfferChange): Promise<number> {
  const revisionIds = change.dependents.filter((d) => d.dependentType === SUBJECT.scriptRevision).map((d) => d.dependentId);
  if (revisionIds.length === 0) return 0;
  return ctx.db(async (tx) => {
    const rows = await tx
      .selectDistinct({ creativeId: scriptRevisions.creativeId })
      .from(scriptRevisions)
      .where(and(eq(scriptRevisions.workspaceId, ctx.workspaceId), inArray(scriptRevisions.id, revisionIds)));
    for (const row of rows) {
      await enqueueJob(ctx, {
        type: 'creative.draft',
        taskKey: `regenerate:${row.creativeId}:${change.toOfferVersionId}`,
        payload: { mode: 'regenerate', creativeId: row.creativeId, reason: change.reason, productId: change.productId },
        subject: { type: SUBJECT.creative, id: row.creativeId },
      });
    }
    return rows.length;
  });
}

export function registerCreativeJobs(): void {
  registerJobHandler('creative.draft', async (job, run) => {
    const creativeId = str(job, 'creativeId');
    if (!creativeId) return { status: 'failed', error: 'The job names no creative.' };
    try {
      const revision =
        str(job, 'mode') === 'regenerate'
          ? await regenerateDraft(run.ctx, creativeId, { reason: str(job, 'reason') ?? undefined, jobId: job.id, signal: run.signal })
          : await draftScript(run.ctx, creativeId, { jobId: job.id, signal: run.signal });
      return { status: 'succeeded', result: { scriptRevisionId: revision.id, revisionNo: revision.revisionNo } };
    } catch (error) {
      return outcomeOf(error);
    }
  });

  registerJobHandler('render.run', async (job, run) =>
    runRenderJob(run.ctx, job.payload, { signal: run.signal, isCancelRequested: run.isCancelRequested, heartbeat: run.heartbeat, jobId: job.id }),
  );
  // A render whose job ended without the handler closing it (pause, worker crash) is closed and its money freed.
  registerJobEndedHook('render.run', (ctx, job) => closeRenderOfEndedJob(ctx, job));

  // One external presenter generation: submit (written ahead), poll, collect, settle.
  registerJobHandler('presenter_gen.run', async (job, run) =>
    runPresenterGenerationJob(run.ctx, job.payload, { signal: run.signal, isCancelRequested: run.isCancelRequested, attempt: job.attempts }),
  );
  // Ended without finishing (a pause, a dead worker): released, resumed later, or held as unknown. Never resent.
  registerJobEndedHook('presenter_gen.run', (ctx, job) => onPresenterGenerationJobEnded(ctx, job));
  // Weekly: Higgsfield usage analytics against the recorded (quoted) costs; flags a gap over 5 %.
  registerJobHandler('presenter_gen.reconcile', async (_job, run) => runPresenterUsageJob(run.ctx, { signal: run.signal }));

  registerJobHandler('quality.check', async (job, run) => {
    const renderId = str(job, 'renderId');
    if (!renderId) return { status: 'failed', error: 'The job names no render.' };
    try {
      const review = await runQualityCheck(run.ctx, renderId);
      return { status: 'succeeded', result: { reviewId: review.id, status: review.status } };
    } catch (error) {
      return outcomeOf(error);
    }
  });

  registerJobHandler('export.build', async (job, run) => {
    const creativeId = str(job, 'creativeId');
    const renderId = str(job, 'renderId');
    if (!creativeId || !renderId) return { status: 'failed', error: 'The job names no creative or render.' };
    try {
      const pkg = await runExportBuild(run.ctx, { creativeId, renderId });
      return { status: 'succeeded', result: { assetId: pkg.asset.id, entries: pkg.manifest.entries } };
    } catch (error) {
      return outcomeOf(error);
    }
  });

  // A price mismatch holds the scripts stating the price; their approved videos stop being
  // public in the same transaction, not when someone next asks for the latest render.
  onPriceConflict('creative', async (ctx, event) => {
    if (event.held.length > 0) await withdrawStaleRenders(ctx);
  });

  onOfferChanged('creative', async (ctx, change) => {
    // The change itself has committed; a failure in any step here must not undo it.
    try {
      // Revisions that use none of the changed fields stay valid and follow the new version.
      await followOfferVersion(ctx, change);
    } catch (error) {
      console.error('[creative] could not move unaffected scripts to the new offer version:', errorMessage(error));
    }
    try {
      await queueRegenerations(ctx, change);
    } catch (error) {
      // The drafts stay held until someone regenerates them.
      console.error('[creative] could not queue regenerations after an offer change:', errorMessage(error));
    }
    try {
      // Approved videos of scripts that are now held stop being publishable at once.
      await withdrawStaleRenders(ctx);
    } catch (error) {
      console.error('[creative] could not withdraw renders after an offer change:', errorMessage(error));
    }
  });
}
