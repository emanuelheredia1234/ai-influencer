import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { jobs } from '@/db/schema';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { HOUR, MINUTE } from '@/lib/time';
import { listActivity } from '@/server/core/activity';
import { listAttention } from '@/server/core/attention';
import type { Ctx } from '@/server/core/context';
import {
  cancelJob,
  cancelMarketingJobs,
  enqueueJob,
  getJob,
  getJobByTaskKey,
  isWorkerRunning,
  listJobs,
  registerJobHandler,
  registerSystemJobHandler,
  retryDelayMs,
  retryJob,
  runPendingJobs,
  startWorker,
  stopWorker,
  taskKeyOf,
  type Job,
} from '@/server/core/jobs';
import { pauseWorkspace, resumeWorkspace } from '@/server/core/policy';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

async function setup() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  const drain = (extra: Parameters<typeof runPendingJobs>[0] = {}) =>
    runPendingJobs({ now: clock.now, workspaceId: ws.ctx.workspaceId, heartbeatMs: 60_000, ...extra });
  return { ...ws, clock, drain };
}

async function reload(ctx: Ctx, job: Job): Promise<Job> {
  const fresh = await getJob(ctx, job.id);
  if (!fresh) throw new Error('job vanished');
  return fresh;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function suite(label: string, postgres: boolean) {
  describe(`job queue (${label})`, () => {
    useTestDb({ postgres });

    it('enqueues a task once per task key and workspace', async () => {
      const a = await setup();
      const b = await setup();
      registerJobHandler('test.noop', async () => ({ status: 'succeeded' }));

      const first = await enqueueJob(a.ctx, {
        type: 'test.noop',
        taskKey: 'weekly:2026-W50',
        category: 'marketing',
        payload: { n: 1 },
      });
      const second = await enqueueJob(a.ctx, {
        type: 'test.noop',
        taskKey: 'weekly:2026-W50',
        category: 'marketing',
        payload: { n: 2 },
      });
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.job.id).toBe(first.job.id);
      expect(second.job.payload).toEqual({ n: 1 });
      expect(first.job).toMatchObject({
        status: 'queued',
        attempts: 0,
        maxAttempts: 3,
        actionOwner: a.user.id,
        workflow: 'system',
      });

      // The same key in another workspace is another task.
      const other = await enqueueJob(b.ctx, { type: 'test.noop', taskKey: 'weekly:2026-W50', category: 'marketing' });
      expect(other.created).toBe(true);
      expect(other.job.id).not.toBe(first.job.id);
      expect((await getJobByTaskKey(a.ctx, 'weekly:2026-W50'))?.id).toBe(first.job.id);
      // Stored keys carry the workspace, so two workspaces can never collide on one key.
      expect(first.job.taskKey).toBe(`${a.ctx.workspaceId}:weekly:2026-W50`);
      expect(taskKeyOf(first.job)).toBe('weekly:2026-W50');
      expect(taskKeyOf(other.job)).toBe('weekly:2026-W50');
      expect(await getJob(b.ctx, first.job.id)).toBeNull();

      // Still one task after it has run: a finished task is not queued again.
      expect(await a.drain()).toBe(1);
      const third = await enqueueJob(a.ctx, { type: 'test.noop', taskKey: 'weekly:2026-W50', category: 'marketing' });
      expect(third).toMatchObject({ created: false, job: { id: first.job.id, status: 'succeeded' } });

      const racing = await Promise.all(
        Array.from({ length: 6 }, () => enqueueJob(a.ctx, { type: 'test.noop', taskKey: 'race', category: 'essential' })),
      );
      expect(racing.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(racing.map((r) => r.job.id)).size).toBe(1);
    });

    it('fills in category and workflow for known job types and insists on them for others', async () => {
      const { ctx } = await setup();
      const known = await enqueueJob(ctx, { type: 'order.reconcile', taskKey: 'order:1' });
      expect(known.job).toMatchObject({ category: 'essential', workflow: 'commerce' });
      const render = await enqueueJob(ctx, { type: 'render.run', taskKey: 'render:1' });
      expect(render.job).toMatchObject({ category: 'marketing', workflow: 'creative' });
      await expect(enqueueJob(ctx, { type: 'test.unknown', taskKey: 'x' })).rejects.toBeInstanceOf(ValidationError);
      await expect(enqueueJob(ctx, { type: 'render.run', taskKey: '' })).rejects.toBeInstanceOf(ValidationError);
      await expect(enqueueJob(ctx, { type: 'render.run', taskKey: 'y', maxAttempts: 0 })).rejects.toBeInstanceOf(ValidationError);
    });

    it('runs jobs by priority, then due time, then in the order they were queued', async () => {
      const { ctx, clock, drain } = await setup();
      const order: string[] = [];
      registerJobHandler('test.order', async (job) => {
        order.push(String(job.payload.name));
        return { status: 'succeeded', result: { name: job.payload.name } };
      });
      const add = (name: string, extra: { priority?: number; runAt?: Date } = {}) =>
        enqueueJob(ctx, { type: 'test.order', taskKey: `order:${name}`, category: 'marketing', payload: { name }, ...extra });

      await add('first');
      await add('second');
      await add('urgent', { priority: 5 });
      await add('overdue', { runAt: new Date(clock.now().getTime() - HOUR) });
      await add('later', { runAt: new Date(clock.now().getTime() + HOUR) });
      await add('third');

      expect(await drain()).toBe(5);
      expect(order).toEqual(['urgent', 'overdue', 'first', 'second', 'third']);

      clock.advance(HOUR);
      expect(await drain()).toBe(1);
      expect(order.at(-1)).toBe('later');
      const done = await getJobByTaskKey(ctx, 'order:urgent');
      expect(done).toMatchObject({
        status: 'succeeded',
        attempts: 1,
        result: { name: 'urgent' },
        lockedBy: null,
        lockedUntil: null,
      });
      expect(done?.finishedAt?.toISOString()).toBe('2026-12-10T18:00:00.000Z');
    });

    it('never hands the same job to two workers', async () => {
      const { ctx, drain } = await setup();
      const runs = new Map<string, number>();
      registerJobHandler('test.once', async (job) => {
        runs.set(job.id, (runs.get(job.id) ?? 0) + 1);
        await sleep(5); // long enough for the other claimers to look at the queue
        return { status: 'succeeded' };
      });
      const total = 24;
      for (let i = 0; i < total; i++) await enqueueJob(ctx, { type: 'test.once', taskKey: `once:${i}`, category: 'marketing' });

      const counts = await Promise.all([drain(), drain(), drain(), drain()]);
      expect(counts.reduce((a, b) => a + b, 0)).toBe(total);
      expect(runs.size).toBe(total);
      expect([...runs.values()].every((n) => n === 1)).toBe(true);
      const finished = await listJobs(ctx, { status: 'succeeded', type: 'test.once', limit: 200 });
      expect(finished).toHaveLength(total);
      expect(finished.every((j) => j.attempts === 1)).toBe(true);
      // On real Postgres the four drains really did overlap.
      if (postgres) expect(counts.filter((n) => n > 0).length).toBeGreaterThan(1);
    });

    it('retries a throwing handler with exponential backoff', async () => {
      const { ctx, clock, drain } = await setup();
      expect([1, 2, 3, 4, 20].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 240_000, HOUR]);

      let calls = 0;
      registerJobHandler('test.flaky', async () => {
        calls++;
        if (calls < 3) throw new Error(`provider timeout ${calls}`);
        return { status: 'succeeded', result: { calls } };
      });
      const { job } = await enqueueJob(ctx, { type: 'test.flaky', taskKey: 'flaky', category: 'marketing' });

      expect(await drain()).toBe(1);
      let current = await reload(ctx, job);
      expect(current).toMatchObject({ status: 'queued', attempts: 1, error: 'provider timeout 1', lockedBy: null });
      expect(current.runAt.getTime() - clock.now().getTime()).toBe(30_000);

      // Not due yet.
      expect(await drain()).toBe(0);
      clock.advance(29_999);
      expect(await drain()).toBe(0);

      clock.advance(1);
      expect(await drain()).toBe(1);
      current = await reload(ctx, job);
      expect(current).toMatchObject({ status: 'queued', attempts: 2, error: 'provider timeout 2' });
      expect(current.runAt.getTime() - clock.now().getTime()).toBe(60_000);

      clock.advance(60_000);
      expect(await drain()).toBe(1);
      expect(await reload(ctx, job)).toMatchObject({ status: 'succeeded', attempts: 3, error: null, result: { calls: 3 } });
      expect(await listAttention(ctx)).toHaveLength(0);
    });

    it('honours an explicit retry delay', async () => {
      const { ctx, clock, drain } = await setup();
      let calls = 0;
      registerJobHandler('test.poll', async () => {
        calls++;
        return calls === 1 ? { status: 'retry', error: 'still processing', delayMs: 5 * MINUTE } : { status: 'succeeded' };
      });
      const { job } = await enqueueJob(ctx, { type: 'test.poll', taskKey: 'poll', category: 'marketing' });
      await drain();
      expect((await reload(ctx, job)).runAt.getTime() - clock.now().getTime()).toBe(5 * MINUTE);
      clock.advance(5 * MINUTE);
      expect(await drain()).toBe(1);
      expect((await reload(ctx, job)).status).toBe('succeeded');
    });

    it('stops for a person when attempts run out: failed job, activity entry, one HELD item', async () => {
      const { ctx, clock, drain } = await setup();
      registerJobHandler('test.broken', async () => {
        throw new Error('renderer exited with code 1');
      });
      const subject = { type: 'creative', id: 'crv_b03' };
      const { job } = await enqueueJob(ctx, {
        type: 'test.broken',
        taskKey: 'broken:1',
        category: 'marketing',
        workflow: 'creative',
        maxAttempts: 2,
        subject,
        payload: { campaignId: 'cmp_1' },
      });

      expect(await drain()).toBe(1);
      expect((await reload(ctx, job)).status).toBe('queued');
      expect(await listAttention(ctx)).toHaveLength(0);

      clock.advance(30_000);
      expect(await drain()).toBe(1);
      const failed = await reload(ctx, job);
      expect(failed).toMatchObject({ status: 'failed', attempts: 2, error: 'renderer exited with code 1', lockedBy: null });
      expect(failed.finishedAt).not.toBeNull();

      // It is not picked up again, however much time passes.
      clock.advance(24 * HOUR);
      expect(await drain()).toBe(0);

      const queue = await listAttention(ctx);
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({
        kind: 'held',
        code: 'job_failed',
        title: 'Test broken failed',
        subjectType: 'creative',
        subjectId: 'crv_b03',
        campaignId: 'cmp_1',
        dedupeKey: 'job_failed:test.broken:creative:crv_b03',
        status: 'open',
      });
      const trail = await listActivity(ctx, { subject });
      expect(trail).toHaveLength(1);
      expect(trail[0]).toMatchObject({ action: 'job.failed', workflow: 'creative', actorType: 'system', campaignId: 'cmp_1' });
      expect(trail[0]!.summary).toContain('after 2 attempts');

      // A second failure for the same type and subject does not add a second item.
      await enqueueJob(ctx, { type: 'test.broken', taskKey: 'broken:2', category: 'marketing', maxAttempts: 1, subject });
      expect(await drain()).toBe(1);
      expect(await listAttention(ctx)).toHaveLength(1);
      // Another subject is another item.
      await enqueueJob(ctx, { type: 'test.broken', taskKey: 'broken:3', category: 'marketing', maxAttempts: 1 });
      expect(await drain()).toBe(1);
      expect((await listAttention(ctx)).map((a) => a.dedupeKey).sort()).toEqual([
        'job_failed:test.broken:broken:3',
        'job_failed:test.broken:creative:crv_b03',
      ]);
    });

    it('fails at once on a failed outcome, and a person can retry it', async () => {
      const { ctx, drain } = await setup();
      let healthy = false;
      registerJobHandler('test.fatal', async () =>
        healthy ? { status: 'succeeded' } : { status: 'failed', error: 'source file is corrupt' },
      );
      const { job } = await enqueueJob(ctx, { type: 'test.fatal', taskKey: 'fatal', category: 'marketing' });

      expect(await drain()).toBe(1);
      expect(await reload(ctx, job)).toMatchObject({ status: 'failed', attempts: 1, error: 'source file is corrupt' });
      expect(await listAttention(ctx)).toHaveLength(1);

      await expect(retryJob(asRole(ctx, 'viewer'), job.id)).rejects.toBeInstanceOf(ForbiddenError);
      healthy = true;
      const requeued = await retryJob(ctx, job.id);
      expect(requeued).toMatchObject({ status: 'queued', attempts: 0, error: null, finishedAt: null });
      expect(await listAttention(ctx)).toHaveLength(0);
      expect(await drain()).toBe(1);
      expect((await reload(ctx, job)).status).toBe('succeeded');
      await expect(retryJob(ctx, 'job_missing')).rejects.toBeInstanceOf(NotFoundError);
    });

    it('parks a job on a held outcome until a person releases it', async () => {
      const { ctx, clock, drain } = await setup();
      let budgetOk = false;
      registerJobHandler('test.needs_budget', async () =>
        budgetOk ? { status: 'succeeded' } : { status: 'held', reason: 'Budget hold: $0.00 left' },
      );
      const { job } = await enqueueJob(ctx, { type: 'test.needs_budget', taskKey: 'held', category: 'marketing' });

      expect(await drain()).toBe(1);
      expect(await reload(ctx, job)).toMatchObject({
        status: 'held',
        holdReason: 'Budget hold: $0.00 left',
        lockedBy: null,
        finishedAt: null,
      });
      clock.advance(24 * HOUR);
      expect(await drain()).toBe(0);
      // A hold is not a failure: nothing is added to the owner's queue by the queue itself.
      expect(await listAttention(ctx)).toHaveLength(0);
      expect((await listActivity(ctx, { subject: { type: 'job', id: job.id } })).map((a) => a.action)).toEqual(['job.held']);

      budgetOk = true;
      await retryJob(ctx, job.id);
      expect(await drain()).toBe(1);
      expect(await reload(ctx, job)).toMatchObject({ status: 'succeeded', holdReason: null });
    });

    it('reclaims a job whose worker stopped extending the lease', async () => {
      const { ctx, clock, drain } = await setup();
      let calls = 0;
      registerJobHandler('test.lease', async () => {
        calls++;
        return { status: 'succeeded' };
      });
      const stuck = await enqueueJob(ctx, { type: 'test.lease', taskKey: 'lease:stuck', category: 'marketing' });
      const spent = await enqueueJob(ctx, {
        type: 'test.lease',
        taskKey: 'lease:spent',
        category: 'marketing',
        subject: { type: 'creative', id: 'crv_9' },
      });
      const alive = await enqueueJob(ctx, { type: 'test.lease', taskKey: 'lease:alive', category: 'marketing' });

      // Three jobs a crashed worker left behind in "running". A lease is a promise between
      // real processes, so it runs on real time, whatever clock the queue was given.
      const lease = (id: string, attempts: number, msFromNow: number) =>
        withSystem((tx) =>
          tx
            .update(jobs)
            .set({
              status: 'running',
              attempts,
              lockedBy: 'dead-worker',
              lockedUntil: new Date(Date.now() + msFromNow),
              startedAt: clock.now(),
            })
            .where(eq(jobs.id, id)),
        );
      await lease(stuck.job.id, 1, -1000);
      // (A "running" row with no lease at all is treated the same way.)
      await withSystem((tx) => tx.update(jobs).set({ lockedUntil: null }).where(eq(jobs.id, stuck.job.id)));
      await lease(spent.job.id, 3, -1000);
      await lease(alive.job.id, 1, MINUTE);

      expect(await drain()).toBe(1);
      expect(calls).toBe(1);
      expect(await reload(ctx, stuck.job)).toMatchObject({ status: 'succeeded', attempts: 2, lockedBy: null });
      // Out of attempts: it fails for good and reaches the owner.
      expect(await reload(ctx, spent.job)).toMatchObject({ status: 'failed', attempts: 3 });
      expect((await listAttention(ctx)).map((a) => a.dedupeKey)).toEqual(['job_failed:test.lease:creative:crv_9']);
      // A lease that is still valid is left alone.
      expect(await reload(ctx, alive.job)).toMatchObject({ status: 'running', lockedBy: 'dead-worker' });

      // Moving the queue's own clock forward does not make a live worker's lease run out ...
      clock.advance(10 * MINUTE);
      expect(await drain()).toBe(0);
      expect(await reload(ctx, alive.job)).toMatchObject({ status: 'running', lockedBy: 'dead-worker' });
      // ... only real time passing without a heartbeat does.
      await lease(alive.job.id, 1, -1);
      expect(await drain()).toBe(1);
      expect(await reload(ctx, alive.job)).toMatchObject({ status: 'succeeded', attempts: 2 });
    });

    it('extends the lease on heartbeat and ignores the result of a worker that lost it', async () => {
      const { ctx, clock, drain } = await setup();
      // What is left of the lease, in real time, each time it is read.
      const left: number[] = [];
      registerJobHandler('test.heartbeat', async (job, run) => {
        const read = async () => (await getJob(run.ctx, job.id))!.lockedUntil!.getTime() - Date.now();
        const nearlyOut = () =>
          withSystem((tx) => tx.update(jobs).set({ lockedUntil: new Date(Date.now() + 1000) }).where(eq(jobs.id, job.id)));
        left.push(await read());
        // The queue's own clock plays no part in a lease.
        clock.advance(10 * MINUTE);
        await nearlyOut();
        await run.heartbeat();
        left.push(await read());
        await nearlyOut();
        // Inside the job's own open scope a heartbeat joins that transaction.
        await run.ctx.db(async () => {
          await run.heartbeat();
        });
        left.push(await read());
        return { status: 'succeeded' };
      });
      const { job } = await enqueueJob(ctx, { type: 'test.heartbeat', taskKey: 'heartbeat', category: 'marketing' });
      expect(await drain({ leaseMs: 2 * MINUTE })).toBe(1);
      // A full two minutes again after the claim and after every heartbeat.
      expect(left).toHaveLength(3);
      for (const ms of left) {
        expect(ms).toBeGreaterThan(2 * MINUTE - 10_000);
        expect(ms).toBeLessThanOrEqual(2 * MINUTE);
      }
      expect((await reload(ctx, job)).status).toBe('succeeded');

      registerJobHandler('test.lost_lease', async (lost, run) => {
        // Another worker takes the job over while this one is still busy.
        await withSystem((tx) => tx.update(jobs).set({ lockedBy: 'other-worker' }).where(eq(jobs.id, lost.id)));
        await run.heartbeat();
        expect(run.isCancelRequested()).toBe(true);
        expect(run.signal.aborted).toBe(true);
        return { status: 'succeeded', result: { from: 'the worker that lost the lease' } };
      });
      const lost = await enqueueJob(ctx, { type: 'test.lost_lease', taskKey: 'lost', category: 'marketing' });
      expect(await drain()).toBe(1);
      expect(await reload(ctx, lost.job)).toMatchObject({ status: 'running', lockedBy: 'other-worker', result: null });
    });

    it('skips marketing jobs of a paused workspace but keeps essential jobs running', async () => {
      const { ctx, drain } = await setup();
      const other = await setup();
      const ran: string[] = [];
      registerJobHandler('test.marketing', async (job) => {
        ran.push(`marketing:${job.workspaceId === ctx.workspaceId ? 'paused' : 'other'}`);
        return { status: 'succeeded' };
      });
      registerJobHandler('test.essential', async () => {
        ran.push('essential');
        return { status: 'succeeded' };
      });

      const before = await enqueueJob(ctx, { type: 'test.marketing', taskKey: 'm:before', category: 'marketing' });
      const paused = await pauseWorkspace(ctx, 'Rights dispute');
      expect(paused).toMatchObject({ changed: true, cancelled: 1, cancelRequested: 0 });
      expect(await reload(ctx, before.job)).toMatchObject({ status: 'cancelled', cancelRequested: true });

      // Work queued during the pause waits; payments and delivery do not.
      const during = await enqueueJob(ctx, { type: 'test.marketing', taskKey: 'm:during', category: 'marketing' });
      const essential = await enqueueJob(ctx, { type: 'test.essential', taskKey: 'e:during', category: 'essential' });
      await enqueueJob(other.ctx, { type: 'test.marketing', taskKey: 'm:other', category: 'marketing' });

      expect(await drain()).toBe(1);
      expect(await other.drain()).toBe(1);
      expect(ran.sort()).toEqual(['essential', 'marketing:other']);
      expect((await reload(ctx, essential.job)).status).toBe('succeeded');
      expect((await reload(ctx, during.job)).status).toBe('queued');

      await resumeWorkspace(ctx);
      expect(await drain()).toBe(1);
      expect((await reload(ctx, during.job)).status).toBe('succeeded');
      expect((await reload(ctx, before.job)).status).toBe('cancelled');
    });

    it('cancels queued jobs at once and asks running jobs to stop', async () => {
      const { ctx, drain } = await setup();
      let started = 0;
      registerJobHandler('test.cancellable', async (job, run) => {
        started++;
        await run.heartbeat();
        expect(run.isCancelRequested()).toBe(false);
        expect(run.signal.aborted).toBe(false);
        // The owner cancels while the job is in flight.
        const cancelled = await cancelJob(ctx, job.id, 'Wrong creative');
        expect(cancelled.outcome).toBe('cancel_requested');
        // Known from the next heartbeat on (the queue also sends one every few seconds).
        expect(run.isCancelRequested()).toBe(false);
        await run.heartbeat();
        expect(run.isCancelRequested()).toBe(true);
        expect(run.signal.aborted).toBe(true);
        run.signal.throwIfAborted();
        return { status: 'succeeded' };
      });

      const queued = await enqueueJob(ctx, { type: 'test.cancellable', taskKey: 'cancel:queued', category: 'marketing' });
      await expect(cancelJob(asRole(ctx, 'viewer'), queued.job.id)).rejects.toBeInstanceOf(ForbiddenError);
      const result = await cancelJob(ctx, queued.job.id, 'No longer needed');
      expect(result).toMatchObject({ outcome: 'cancelled', job: { status: 'cancelled', error: 'No longer needed' } });
      expect(await drain()).toBe(0);
      expect(started).toBe(0);
      expect((await cancelJob(ctx, queued.job.id)).outcome).toBe('already_finished');
      await expect(cancelJob(ctx, 'job_missing')).rejects.toBeInstanceOf(NotFoundError);

      const running = await enqueueJob(ctx, { type: 'test.cancellable', taskKey: 'cancel:running', category: 'marketing' });
      expect(await drain()).toBe(1);
      expect(started).toBe(1);
      // Cancelled, not retried and not reported as a failure.
      expect(await reload(ctx, running.job)).toMatchObject({ status: 'cancelled', attempts: 1, cancelRequested: true });
      expect(await drain()).toBe(0);
      expect(await listAttention(ctx)).toHaveLength(0);
    });

    it('aborts the signal of a running job when cancellation is requested from outside', async () => {
      const { ctx, drain } = await setup();
      let sawAbort: unknown = null;
      registerJobHandler('test.long', async (job, run) => {
        void cancelMarketingJobs(ctx, 'Workspace paused');
        // No polling by the handler: the queue's own heartbeat notices the request.
        await new Promise<void>((resolve) => run.signal.addEventListener('abort', () => resolve(), { once: true }));
        sawAbort = run.signal.reason;
        throw run.signal.reason;
      });
      registerJobHandler('test.essential_long', async () => ({ status: 'succeeded' }));

      const marketing = await enqueueJob(ctx, { type: 'test.long', taskKey: 'long', category: 'marketing' });
      const waiting = await enqueueJob(ctx, {
        type: 'test.long',
        taskKey: 'long:waiting',
        category: 'marketing',
        runAt: new Date('2027-01-01T00:00:00Z'),
      });
      const essential = await enqueueJob(ctx, {
        type: 'test.essential_long',
        taskKey: 'essential',
        category: 'essential',
        runAt: new Date('2027-01-01T00:00:00Z'),
      });

      expect(await drain({ heartbeatMs: 10 })).toBe(1);
      expect(String(sawAbort)).toContain('Cancellation was requested');
      expect((await reload(ctx, marketing.job)).status).toBe('cancelled');
      expect((await reload(ctx, waiting.job)).status).toBe('cancelled');
      // Essential work is not touched by the pause control.
      expect(await reload(ctx, essential.job)).toMatchObject({ status: 'queued', cancelRequested: false });
      const trail = await listActivity(ctx, { workflow: 'coordinator' });
      expect(trail.find((a) => a.action === 'job.marketing_cancelled')?.detail).toMatchObject({
        cancelled: 1,
        cancelRequested: 1,
      });
      await expect(cancelMarketingJobs(asRole(ctx, 'editor'), 'nope')).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('does not start or retry a job past its deadline', async () => {
      const { ctx, clock, drain } = await setup();
      let calls = 0;
      registerJobHandler('test.deadline', async () => {
        calls++;
        throw new Error('not yet');
      });
      const late = await enqueueJob(ctx, {
        type: 'test.deadline',
        taskKey: 'deadline:late',
        category: 'marketing',
        deadlineAt: new Date(clock.now().getTime() - 1),
      });
      const tight = await enqueueJob(ctx, {
        type: 'test.deadline',
        taskKey: 'deadline:tight',
        category: 'marketing',
        deadlineAt: new Date(clock.now().getTime() + 10_000),
      });
      expect(await drain()).toBe(2);
      expect(calls).toBe(1);
      expect(await reload(ctx, late.job)).toMatchObject({
        status: 'failed',
        error: 'Its deadline passed before it could start.',
      });
      // The next attempt would fall after the deadline, so it fails now instead of waiting.
      const failed = await reload(ctx, tight.job);
      expect(failed).toMatchObject({ status: 'failed', attempts: 1 });
      expect(failed.error).toContain('no time left before its deadline');
    });

    it('gives the handler a system context for the job workspace, owned by whoever queued it', async () => {
      const { ctx, clock, user, drain } = await setup();
      let seen: Ctx | null = null;
      registerJobHandler('test.ctx', async (job, run) => {
        seen = run.ctx;
        // Follow-up work queued by a job keeps the same accountable person.
        await enqueueJob(run.ctx, { type: 'test.ctx_child', taskKey: `child:${job.id}`, category: 'marketing' });
        return { status: 'succeeded' };
      });
      registerJobHandler('test.ctx_child', async () => ({ status: 'succeeded' }));
      await enqueueJob(ctx, { type: 'test.ctx', taskKey: 'ctx', category: 'marketing' });

      // The follow-up job is run by the same drain.
      expect(await drain()).toBe(2);
      const handlerCtx = seen as Ctx | null;
      expect(handlerCtx?.workspaceId).toBe(ctx.workspaceId);
      expect(handlerCtx?.actor).toMatchObject({ type: 'system', id: user.id, role: null });
      expect(handlerCtx?.now().toISOString()).toBe(clock.now().toISOString());
      const children = await listJobs(ctx, { type: 'test.ctx_child' });
      expect(children).toHaveLength(1);
      expect(children[0]).toMatchObject({ actionOwner: user.id, status: 'succeeded' });
    });

    it('leaves job types without a handler in the queue, and reports a handler that returns nothing', async () => {
      const { ctx, drain } = await setup();
      const orphan = await enqueueJob(ctx, { type: 'test.nobody_home', taskKey: 'orphan', category: 'marketing' });
      expect(await drain()).toBe(0);
      expect((await reload(ctx, orphan.job)).status).toBe('queued');

      registerJobHandler('test.silent', (async () => undefined) as never);
      const silent = await enqueueJob(ctx, { type: 'test.silent', taskKey: 'silent', category: 'marketing' });
      expect(await drain({ types: ['test.silent'] })).toBe(1);
      expect(await reload(ctx, silent.job)).toMatchObject({ status: 'failed', error: 'The handler returned no outcome.' });
    });

    it('runs system jobs without a workspace', async () => {
      const clock = fixedClock('2026-12-10T18:00:00.000Z');
      const type = `test.sweep.${postgres ? 'pg' : 'embedded'}`;
      let sweptAt: Date | null = null;
      registerSystemJobHandler(type, async (_job, run) => {
        sweptAt = run.now();
        return { status: 'succeeded', result: { removed: 0 } };
      });
      const first = await enqueueJob(
        null,
        { type, taskKey: 'retention:2026-12-10', category: 'essential' },
        { now: clock.now() },
      );
      const again = await enqueueJob(
        null,
        { type, taskKey: 'retention:2026-12-10', category: 'essential' },
        { now: clock.now() },
      );
      expect(first.created).toBe(true);
      expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
      expect(first.job).toMatchObject({ workspaceId: null, actionOwner: 'system' });

      expect(await runPendingJobs({ now: clock.now, types: [type] })).toBe(1);
      expect((sweptAt as Date | null)?.toISOString()).toBe('2026-12-10T18:00:00.000Z');
      const [row] = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, first.job.id)));
      expect(row).toMatchObject({ status: 'succeeded', result: { removed: 0 } });
    });

    it('refuses to drain the queue from inside a database scope', async () => {
      const { ctx } = await setup();
      await expect(ctx.db(() => runPendingJobs())).rejects.toThrow('outside any database scope');
    });

    it('runs one worker loop per process', async () => {
      const ws = await createTestWorkspace();
      const done: string[] = [];
      const type = `test.worker.${postgres ? 'pg' : 'embedded'}`;
      registerJobHandler(type, async (job) => {
        done.push(String(job.payload.n));
        return { status: 'succeeded' };
      });

      expect(isWorkerRunning()).toBe(false);
      expect(startWorker({ pollMs: 10, types: [type] })).toBe(true);
      expect(startWorker({ pollMs: 10, types: [type] })).toBe(false);
      expect(isWorkerRunning()).toBe(true);
      try {
        for (let n = 1; n <= 5; n++)
          await enqueueJob(ws.ctx, { type, taskKey: `worker:${n}`, category: 'marketing', payload: { n } });
        for (let waited = 0; done.length < 5 && waited < 5000; waited += 10) await sleep(10);
        expect(done.sort()).toEqual(['1', '2', '3', '4', '5']);
      } finally {
        await stopWorker();
      }
      expect(isWorkerRunning()).toBe(false);
      await stopWorker(); // stopping twice is harmless
      expect((await listJobs(ws.ctx, { type })).every((j) => j.status === 'succeeded')).toBe(true);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
