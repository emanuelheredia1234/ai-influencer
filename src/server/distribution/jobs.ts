/** Job handlers owned by the distribution domain. Called once at boot by src/server/register.ts. */
import { registerJobEndedHook, registerJobHandler } from '@/server/core';
import { handleMetricsImport } from './metrics';
import { reopenUnsentRelease } from './publications';
import { GUARD_JOB, handleGuard, handlePoll, handleReconcile, handleRelease } from './release';

export function registerDistributionJobs(): void {
  registerJobHandler('publication.release', (job, run) => handleRelease(job, run.ctx, run.signal));
  // A release cancelled (pause, cancelJob) or failed before anything was sent goes back to approved.
  registerJobEndedHook('publication.release', (ctx, job) => reopenUnsentRelease(ctx, job));
  registerJobHandler('publication.poll', (job, run) => handlePoll(job, run.ctx));
  registerJobHandler('publication.reconcile', (job, run) => handleReconcile(job, run.ctx));
  registerJobHandler('metrics.import', (job, run) => handleMetricsImport(job, run.ctx));
  // Essential in JOB_TYPES, so a pause cannot stop it (see GUARD_POLICY).
  registerJobHandler(GUARD_JOB.type, (job, run) => handleGuard(job, run.ctx, run.signal));
}
