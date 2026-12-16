import { describe, expect, it } from 'vitest';
import { MINUTE } from '@/lib/time';
import type { Ctx } from '@/server/core/context';
import {
  enqueueJob,
  getJob,
  registerJobHandler,
  runPendingJobs,
  startWorker,
  stopWorker,
  type Job,
  type JobOutcome,
} from '@/server/core/jobs';
import { pauseWorkspace } from '@/server/core/policy';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

/*
 * Job queue cases that came out of an adversarial review: a worker racing its own earlier
 * execution, a scoped drain on a clock that runs ahead, and a caller choosing its own category.
 */

async function reload(ctx: Ctx, job: Job): Promise<Job> {
  const fresh = await getJob(ctx, job.id);
  if (!fresh) throw new Error('job vanished');
  return fresh;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  for (let waited = 0; waited < timeoutMs; waited += 10) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

function suite(label: string, postgres: boolean) {
  describe(`review: job queue (${label})`, () => {
    useTestDb({ postgres });

    /*
     * The in-process worker uses ONE id for all its slots. When a lease expires while the
     * handler is still alive (blocked event loop, heartbeats failing) and the same worker
     * claims the job again, the first execution must not pass for the holder of the new claim:
     * its heartbeat reports the lease lost and its outcome is discarded. The lease is fenced
     * by a token per claim, not by the worker.
     */
    it('a superseded execution is told it lost the lease and cannot decide the job', async () => {
      const ws = await createTestWorkspace();
      const type = `review.stale.${label}`;
      const gates: (() => void)[] = [];
      let open = false;
      let calls = 0;
      let firstSawLeaseLost: boolean | null = null;

      registerJobHandler(type, async (_job, run): Promise<JobOutcome> => {
        const attempt = ++calls;
        if (!open) await new Promise<void>((resolve) => gates.push(resolve));
        if (attempt === 1) {
          await run.heartbeat();
          firstSawLeaseLost = run.signal.aborted;
          return { status: 'failed', error: 'the superseded attempt gave up' };
        }
        return { status: 'succeeded', result: { attempt } };
      });

      const { job } = await enqueueJob(ws.ctx, { type, taskKey: 'stale', category: 'marketing', maxAttempts: 3 });
      // No automatic heartbeat within the test: the first attempt's lease runs out after 1.5 s.
      startWorker({ pollMs: 10, leaseMs: 1500, heartbeatMs: 10 * MINUTE, concurrency: 2, types: [type] });
      try {
        // The lease expires, the job is taken back and the same worker claims it again.
        await waitFor('the second attempt to start', () => calls === 2);
        expect(await reload(ws.ctx, job)).toMatchObject({ status: 'running', attempts: 2 });

        // Now the first, superseded execution finishes (well inside the second attempt's lease).
        gates[0]!();
        await waitFor('the first execution to return', () => firstSawLeaseLost !== null);
        await sleep(150); // time for its outcome to be recorded, if it is going to be

        const whileSecondRuns = await reload(ws.ctx, job);
        gates[1]?.();
        await waitFor('the job to settle', async () => (await reload(ws.ctx, job)).status !== 'running');
        const final = await reload(ws.ctx, job);

        expect({
          firstSawLeaseLost,
          whileSecondRuns: whileSecondRuns.status,
          final: final.status,
          result: final.result,
        }).toEqual({ firstSawLeaseLost: true, whileSecondRuns: 'running', final: 'succeeded', result: { attempt: 2 } });
      } finally {
        open = true;
        for (const release of gates) release();
        await stopWorker();
      }
    });

    /*
     * A drain for workspace A whose clock runs ahead of real time (a test clock, the demo
     * seed's clock) must leave workspace B's running job with the worker that has it: a scoped
     * run takes back nothing outside its scope, and leases are judged in real time, never by
     * an injected clock.
     */
    it('draining one workspace does not take back a job another workspace is running', async () => {
      const a = await createTestWorkspace({ name: 'A' });
      const b = await createTestWorkspace({ name: 'B' });
      const type = `review.scope.${label}`;
      let release: () => void = () => undefined;
      let started = false;
      registerJobHandler(type, async () => {
        started = true;
        await new Promise<void>((resolve) => (release = resolve));
        return { status: 'succeeded' };
      });

      // Workspace B's job is running under an ordinary worker: real time, two-minute lease.
      const { job } = await enqueueJob(b.ctx, { type, taskKey: 'b:long', category: 'marketing' });
      const running = runPendingJobs({ workspaceId: b.ctx.workspaceId, heartbeatMs: 10 * MINUTE, max: 1 });
      try {
        await waitFor('the job of workspace B to start', () => started);

        // A drain for workspace A only, with a clock ten minutes ahead.
        const ahead = () => new Date(Date.now() + 10 * MINUTE);
        expect(await runPendingJobs({ now: ahead, workspaceId: a.ctx.workspaceId, heartbeatMs: 10 * MINUTE })).toBe(0);
        const during = (await reload(b.ctx, job)).status;

        release();
        await running;
        expect({ during, after: (await reload(b.ctx, job)).status }).toEqual({ during: 'running', after: 'succeeded' });
      } finally {
        release();
        await running;
      }
    });

    /*
     * Whether a job stops on pause is decided by JOB_TYPES, not by whoever queues it. A known
     * marketing type queued as `essential` is still marketing work: the pause cancels it and
     * it does not run while the workspace is paused (REQUIREMENTS W3).
     */
    it('a known marketing job type cannot be queued as essential to get past a pause', async () => {
      const clock = fixedClock('2026-12-10T18:00:00.000Z');
      const { ctx } = await createTestWorkspace({ now: clock.now });
      let ran = 0;
      registerJobHandler('render.run', async () => {
        ran++;
        return { status: 'succeeded' };
      });

      const { job } = await enqueueJob(ctx, { type: 'render.run', taskKey: 'render:r1', category: 'essential' });
      const paused = await pauseWorkspace(ctx, 'Rights dispute');
      await runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, heartbeatMs: 10 * MINUTE });

      expect({ category: job.category, cancelledByPause: paused.cancelled, ran }).toEqual({
        category: 'marketing',
        cancelledByPause: 1,
        ran: 0,
      });
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
