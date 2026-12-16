/** Job handlers owned by the distribution domain. Called once at boot by src/server/register.ts. */
import { registerJobHandler } from '@/server/core';
import { handleMetricsImport } from './metrics';
import { GUARD_JOB, handleGuard, handlePoll, handleReconcile, handleRelease } from './release';

export function registerDistributionJobs(): void {
  registerJobHandler('publication.release', (job, run) => handleRelease(job, run.ctx, run.signal));
  registerJobHandler('publication.poll', (job, run) => handlePoll(job, run.ctx));
  registerJobHandler('publication.reconcile', (job, run) => handleReconcile(job, run.ctx));
  registerJobHandler('metrics.import', (job, run) => handleMetricsImport(job, run.ctx));
  // Not in JOB_TYPES yet: queued with category essential so a pause cannot stop it (see GUARD_POLICY).
  registerJobHandler(GUARD_JOB.type, (job, run) => handleGuard(job, run.ctx, run.signal));
}
