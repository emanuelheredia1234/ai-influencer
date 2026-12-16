/** Job handlers owned by the operations domain. Called once at boot by src/server/register.ts. */
import { errorMessage, isAppError } from '@/lib/errors';
import { registerJobHandler, registerSystemJobHandler } from '@/server/core';
import { advancePreviewRun } from './coordinator';
import { runRetentionSweep } from './retention';
import { runWeeklyReview } from './weekly';

export function registerOperationsJobs(): void {
  // One coordinator tick of a campaign preview (REQUIREMENTS W1).
  registerJobHandler('campaign.build_preview', (job, run) => advancePreviewRun(run.ctx, job, { signal: run.signal }));

  // The weekly review: one experiment with cost, evidence and a rollback version (Q4, K2).
  registerJobHandler('review.weekly', async (_job, run) => {
    try {
      const review = await runWeeklyReview(run.ctx);
      return { status: 'succeeded', result: { week: review.week, status: review.status } };
    } catch (error) {
      if (isAppError(error) && error.status < 500) return { status: 'held', reason: error.message };
      return { status: 'retry', error: errorMessage(error) };
    }
  });

  // Daily retention sweep across workspaces (O8). Essential: it runs while marketing is paused.
  registerSystemJobHandler('retention.sweep', async (_job, run) => {
    const result = await runRetentionSweep({ now: run.now });
    return {
      status: 'succeeded',
      result: {
        sessions: result.sessions,
        invites: result.invites,
        workspaces: result.workspaces,
        expiredGrants: result.expiredGrants,
        purged: result.purged,
        errors: result.errors.slice(0, 20),
        nextRunAt: result.nextRunAt.toISOString(),
      },
    };
  });
}
