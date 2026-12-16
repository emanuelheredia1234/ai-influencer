/** Job handlers owned by the traffic domain. Called once at boot by src/server/register.ts. */
import { registerJobHandler } from '@/server/core';
import { evaluateExperiment, scheduleNextEvaluation } from './experiments';

export function registerTrafficJobs(): void {
  // One evaluation step of a page test; it queues the next look itself while the test is open.
  registerJobHandler('experiment.evaluate', async (job, run) => {
    const experimentId = typeof job.payload.experimentId === 'string' ? job.payload.experimentId : null;
    if (!experimentId) return { status: 'failed', error: 'The job does not name a test.' };
    const outcome = await evaluateExperiment(run.ctx, experimentId);
    await scheduleNextEvaluation(run.ctx, outcome);
    return { status: 'succeeded', result: { status: outcome.experiment.status, pending: outcome.pending } };
  });
}
