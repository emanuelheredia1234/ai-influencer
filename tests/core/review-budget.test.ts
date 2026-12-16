import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem, type Engine } from '@/db/client';
import { aiRequests, budgets, campaigns, products } from '@/db/schema';
import { ConflictError, isAppError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { HOUR, MINUTE } from '@/lib/time';
import {
  approveBudget,
  getBudgetSummary,
  recordAiSpend,
  releaseReservation,
  reserveCost,
  settleCost,
  type ReserveInput,
} from '@/server/core/budget';
import type { Ctx } from '@/server/core/context';
import { cancelJob, enqueueJob, getJob, registerJobHandler, retryJob, runPendingJobs } from '@/server/core/jobs';
import { pauseWorkspace, resumeWorkspace } from '@/server/core/policy';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

/*
 * Budget cases that came out of an adversarial review: retries, cancelled work, amounts out of
 * range, and races that only a second connection or a shared open scope can produce.
 */

const DECEMBER = '2026-12';
const JANUARY = '2027-01';
const quote = { provider: 'ffmpeg-local', unitMinor: 250, units: 1 };

function request(taskKey: string, estimateMaxMinor: number, extra: Partial<ReserveInput> = {}): ReserveInput {
  return { taskKey, purpose: `render ${taskKey}`, estimateMaxMinor, quote, ...extra };
}

async function withBudget(capMinor: number) {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  await approveBudget(ws.ctx, { period: DECEMBER, capMinor, fixedMinor: 0 });
  return { ...ws, clock };
}

/** What a caught error is, for comparing outcomes: an AppError code, or "raw" for anything else. */
async function outcomeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    const value = await run();
    return typeof value === 'object' && value !== null && 'ok' in value ? `returned ok=${String(value.ok)}` : 'returned';
  } catch (error) {
    return isAppError(error) ? `AppError:${error.code}` : 'raw database error';
  }
}

/** For every month: what the budget row says is reserved, against the sum of its active reservations. */
async function reservedByMonth(engine: Engine, ctx: Ctx): Promise<Record<string, { row: number; activeReservations: number }>> {
  const rows = await engine.raw.rows<{ period: string; reserved: number; active: number }>(
    `select b.period, b.reserved_minor as reserved,
            coalesce((select sum(r.estimate_max_minor) from cost_reservations r
                      where r.budget_id = b.id and r.status = 'active'), 0)::int as active
     from budgets b where b.workspace_id = $1`,
    [ctx.workspaceId],
  );
  return Object.fromEntries(rows.map((r) => [r.period, { row: Number(r.reserved), activeReservations: Number(r.active) }]));
}

function suite(label: string, postgres: boolean) {
  describe(`review: budget (${label})`, () => {
    const db = useTestDb({ postgres });

    /*
     * A job that failed after costing money settles that cost ("keep actual costs even for
     * failed renders"). When the queue then retries it, the settled reservation must not count
     * as a grant: a second paid attempt is either refused or really budgeted, and its bill is
     * never dropped.
     */
    it('does not wave a retry through on a reservation that was already settled', async () => {
      const { ctx } = await withBudget(500);
      const first = await reserveCost(ctx, request('render:r1', 500));
      if (!first.ok) throw new Error('expected a reservation');
      // Attempt 1 failed after the provider charged the full amount: the month is now spent.
      await settleCost(ctx, first.reservation.id, { actualMinor: 500, memo: 'attempt 1 (failed)' });
      expect(await getBudgetSummary(ctx)).toMatchObject({ spentMinor: 500, availableMinor: 0 });

      // Attempt 2 of the same job asks again before doing the paid work a second time.
      const retry = await reserveCost(ctx, request('render:r1', 500));
      const moneyHeld = retry.ok && retry.reservation.status === 'active';
      // ... and reports what the second attempt cost.
      if (retry.ok) await settleCost(ctx, retry.reservation.id, { actualMinor: 500, memo: 'attempt 2' });
      const after = await getBudgetSummary(ctx);

      // Either the retry is refused, or money is really held for it and its bill is recorded.
      expect({ waved: retry.ok && !moneyHeld, secondBillLost: retry.ok && after!.spentMinor === 500 }).toEqual({
        waved: false,
        secondBillLost: false,
      });
    });

    /*
     * Money columns are 32-bit. An amount they cannot hold is answered like any other bad
     * input, with a ValidationError or a refusal, never with the driver's "out of range".
     */
    it('answers amounts beyond the column range with a validation error or a refusal', async () => {
      const { ctx } = await withBudget(1000);
      const reserved = await reserveCost(ctx, request('render:small', 100));
      if (!reserved.ok) throw new Error('expected a reservation');
      const tooBig = 3_000_000_000;

      const outcomes = {
        approve: await outcomeOf(() => approveBudget(ctx, { period: JANUARY, capMinor: tooBig, fixedMinor: 0 })),
        reserve: await outcomeOf(() => reserveCost(ctx, request('render:huge', tooBig))),
        settle: await outcomeOf(() => settleCost(ctx, reserved.reservation.id, { actualMinor: tooBig })),
        aiSpend: await outcomeOf(() => recordAiSpend(ctx, tooBig)),
      };
      const escaped = Object.entries(outcomes)
        .filter(([, outcome]) => outcome === 'raw database error')
        .map(([call]) => call);
      expect(escaped).toEqual([]);
    });

    /*
     * Cancelling a QUEUED job (by hand or by the pause control) never runs its handler, so the
     * queue itself gives back what was reserved for it, whichever way round job and
     * reservation were linked. Such a job owes no bill either: it must not hold up later work
     * with `missing_bill`.
     */
    it('gives back the money reserved for a job that was cancelled before it started', async () => {
      const { ctx, clock } = await withBudget(1000);
      const drain = () => runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, heartbeatMs: 10 * MINUTE });
      let started = 0;
      registerJobHandler('render.run', async () => {
        started++;
        return { status: 'succeeded' };
      });

      // Budget before work: the job is queued and its maximum cost reserved in one transaction.
      const viaPause = await ctx.db(async () => {
        const { job } = await enqueueJob(ctx, {
          type: 'render.run',
          taskKey: 'render:r1',
          runAt: new Date(clock.now().getTime() + HOUR),
        });
        const reserved = await reserveCost(ctx, request('render:r1', 250, { jobId: job.id }));
        if (!reserved.ok) throw new Error('expected a reservation');
        return { job, reservation: reserved.reservation };
      });
      // The other way round: reserve first, hand the reservation to the job.
      const first = await reserveCost(ctx, request('render:r2', 250));
      if (!first.ok) throw new Error('expected a reservation');
      const viaCancel = await enqueueJob(ctx, {
        type: 'render.run',
        taskKey: 'render:r2',
        runAt: new Date(clock.now().getTime() + HOUR),
        costReservationId: first.reservation.id,
      });

      await cancelJob(ctx, viaCancel.job.id, 'Not needed.');
      await pauseWorkspace(ctx, 'Rights dispute');
      await resumeWorkspace(ctx);
      clock.advance(2 * HOUR);
      await drain();
      expect(started).toBe(0);
      expect((await getJob(ctx, viaPause.job.id))?.status).toBe('cancelled');

      const next = await reserveCost(ctx, request('render:r3', 250));
      const summary = await getBudgetSummary(ctx);
      expect({
        reservedForCancelledWork: summary!.reservedMinor - (next.ok ? 250 : 0),
        nextRender: next.ok ? 'reserved' : next.hold.code,
      }).toEqual({ reservedForCancelledWork: 0, nextRender: 'reserved' });
    });

    /*
     * `ctx.db` is re-entrant: two reservations started together inside ONE open scope share
     * its transaction, so row locks do not make them take turns. The campaign's limit has to
     * hold there too, which it only can if checking it and reserving are one statement.
     */
    it('keeps a campaign inside its cap when two reservations share one open scope', async () => {
      const { ctx } = await withBudget(1000);
      const productId = newId('product');
      const campaignId = newId('campaign');
      await ctx.db(async (tx) => {
        await tx
          .insert(products)
          .values({ id: productId, workspaceId: ctx.workspaceId, name: 'Monday Map', slug: productId, createdBy: 'test' });
        await tx.insert(campaigns).values({
          id: campaignId,
          workspaceId: ctx.workspaceId,
          productId,
          name: 'Launch',
          code: campaignId,
          budgetCapMinor: 500,
          createdBy: 'test',
        });
      });

      const results = await ctx.db(() =>
        Promise.all([
          reserveCost(ctx, request('render:tour', 300, { campaignId })),
          reserveCost(ctx, request('render:example', 300, { campaignId })),
        ]),
      );
      const reservedForCampaign = results.reduce((sum, r) => sum + (r.ok ? r.reservation.estimateMaxMinor : 0), 0);
      expect(reservedForCampaign).toBeLessThanOrEqual(500);
    });

    /*
     * The same holds for a job the queue closes itself without running it: one that only came
     * up after its deadline. Nothing was done, so nothing stays reserved.
     */
    it('gives back the money reserved for a job that missed its deadline before it could start', async () => {
      const { ctx, clock } = await withBudget(1000);
      let started = 0;
      registerJobHandler('render.run', async () => {
        started++;
        return { status: 'succeeded' };
      });
      const reserved = await reserveCost(ctx, request('render:late', 250));
      if (!reserved.ok) throw new Error('expected a reservation');
      const { job } = await enqueueJob(ctx, {
        type: 'render.run',
        taskKey: 'render:late',
        deadlineAt: new Date(clock.now().getTime() + MINUTE),
        runAt: new Date(clock.now().getTime() + HOUR),
        costReservationId: reserved.reservation.id,
      });

      clock.advance(HOUR);
      expect(await runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, heartbeatMs: 10 * MINUTE })).toBe(1);
      expect(started).toBe(0);
      expect(await getJob(ctx, job.id)).toMatchObject({ status: 'failed', startedAt: null });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, availableMinor: 1000 });

      clock.advance(HOUR);
      expect((await reserveCost(ctx, request('render:next', 250))).ok).toBe(true);
    });

    /*
     * A job that DID start and then stopped without a bill is the other case: its cost is
     * unknown, so its reservation stays and new paid work waits for a person (REQUIREMENTS B6).
     */
    it('keeps the reservation of a job that was cancelled after it had started', async () => {
      const { ctx, clock } = await withBudget(1000);
      const drain = () => runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, heartbeatMs: 10 * MINUTE });
      registerJobHandler('render.run', async () => ({ status: 'retry', error: 'the renderer is busy', delayMs: HOUR }));
      const { job } = await enqueueJob(ctx, { type: 'render.run', taskKey: 'render:half' });
      const reserved = await reserveCost(ctx, request('render:half', 250, { jobId: job.id }));
      if (!reserved.ok) throw new Error('expected a reservation');
      expect(await drain()).toBe(1);

      // Waiting for its second attempt, it is cancelled.
      expect((await cancelJob(ctx, job.id)).outcome).toBe('cancelled');
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 250 });
      clock.advance(HOUR);
      expect(await reserveCost(ctx, request('render:other', 250))).toMatchObject({ ok: false, hold: { code: 'missing_bill' } });
      // A person reports that it cost nothing after all; work goes on.
      await releaseReservation(ctx, reserved.reservation.id, 'The first attempt never reached the provider.');
      expect((await reserveCost(ctx, request('render:other', 250))).ok).toBe(true);
    });

    it('does not reserve for a job that already ended without starting', async () => {
      const { ctx, clock } = await withBudget(1000);
      registerJobHandler('render.run', async () => ({ status: 'succeeded' }));
      const { job } = await enqueueJob(ctx, {
        type: 'render.run',
        taskKey: 'render:gone',
        runAt: new Date(clock.now().getTime() + HOUR),
      });
      await cancelJob(ctx, job.id);
      // Nobody would ever release it: the job will not run and its cancellation is over.
      await expect(reserveCost(ctx, request('render:gone', 250, { jobId: job.id }))).rejects.toBeInstanceOf(ConflictError);
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0 });

      // Queued again by a person, it can be budgeted like any waiting job.
      await retryJob(ctx, job.id);
      expect((await reserveCost(ctx, request('render:gone', 250, { jobId: job.id }))).ok).toBe(true);
    });

    it('says a task is already billed, and refuses a second, different bill for it', async () => {
      const { ctx } = await withBudget(1000);
      const first = await reserveCost(ctx, request('render:r1', 300));
      if (!first.ok) throw new Error('expected a reservation');
      await settleCost(ctx, first.reservation.id, { actualMinor: 200 });

      expect(await reserveCost(ctx, request('render:r1', 300))).toMatchObject({
        ok: false,
        hold: { code: 'already_settled', availableMinor: 800 },
      });
      // The same bill reported twice is one bill; another amount is a bill this reservation cannot take.
      expect(await settleCost(ctx, first.reservation.id, { actualMinor: 200 })).toMatchObject({ actualMinor: 200 });
      await expect(settleCost(ctx, first.reservation.id, { actualMinor: 250 })).rejects.toBeInstanceOf(ConflictError);
      expect(await getBudgetSummary(ctx)).toMatchObject({ spentMinor: 200, reservedMinor: 0 });

      // The next attempt is new paid work under its own key.
      const second = await reserveCost(ctx, request('render:r1:2', 300));
      expect(second).toMatchObject({ ok: true, created: true });
    });

    /* Row locks do not separate two calls in one open scope; only one of them may move the money. */
    it('moves the money once when a reservation is settled or released twice in one open scope', async () => {
      const { ctx } = await withBudget(1000);
      const toSettle = await reserveCost(ctx, request('render:twice', 300));
      const toRelease = await reserveCost(ctx, request('render:dropped', 200));
      if (!toSettle.ok || !toRelease.ok) throw new Error('expected reservations');

      await ctx.db(() =>
        Promise.all([
          settleCost(ctx, toSettle.reservation.id, { actualMinor: 120 }),
          settleCost(ctx, toSettle.reservation.id, { actualMinor: 120 }),
          releaseReservation(ctx, toRelease.reservation.id, 'not needed'),
          releaseReservation(ctx, toRelease.reservation.id, 'not needed'),
        ]),
      );
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 120, availableMinor: 880 });
    });

    if (postgres) {
      /*
       * A late bill for a released reservation races with the same task being reserved again
       * in a new month. While the bill waits for the old month's row, the reservation moves to
       * the new month; the bill must then settle against the month the reservation belongs to
       * NOW, or one month goes negative and the other keeps the amount reserved forever.
       */
      it('keeps every month consistent when a late bill races with a re-reservation in a new month', async () => {
        const { ctx, clock } = await withBudget(1000);
        await approveBudget(ctx, { period: JANUARY, capMinor: 1000, fixedMinor: 0 });
        const first = await reserveCost(ctx, request('render:x', 400));
        if (!first.ok) throw new Error('expected a reservation');
        await releaseReservation(ctx, first.reservation.id, 'blocked before it started');

        const [december] = await withSystem((tx) =>
          tx
            .select({ id: budgets.id })
            .from(budgets)
            .where(and(eq(budgets.workspaceId, ctx.workspaceId), eq(budgets.period, DECEMBER))),
        );
        const [database] = await db.engine().raw.rows<{ name: string }>('select current_database() as name');
        const url = new URL(process.env.TEST_DATABASE_URL!);
        url.pathname = `/${database!.name}`;
        const { Client } = await import('pg');
        const blocker = new Client({ connectionString: url.toString() });
        await blocker.connect();
        try {
          // Something else holds December's budget row for a moment (any other budget write).
          await blocker.query('begin');
          await blocker.query('select id from budgets where id = $1 for update', [december!.id]);

          // The late bill has read the reservation (still December's) and now waits for that row.
          const lateBill = settleCost(ctx, first.reservation.id, { actualMinor: 300, memo: 'late bill' });
          for (let waited = 0; waited < 5000; waited += 20) {
            const waiting = await blocker.query(
              `select 1 from pg_locks l join pg_database d on d.oid = l.database
               where not l.granted and d.datname = current_database()`,
            );
            if (waiting.rowCount) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }

          // Meanwhile it is January and the same task is reserved again, under January's budget.
          clock.set('2027-01-05T18:00:00.000Z');
          const again = await reserveCost(ctx, request('render:x', 400));
          expect(again).toMatchObject({ ok: true, created: true });

          await blocker.query('commit');
          await lateBill;
        } finally {
          await blocker.query('rollback').catch(() => undefined);
          await blocker.end();
        }

        // Each month's row must equal the sum of its active reservations, and never be negative.
        const months = await reservedByMonth(db.engine(), ctx);
        expect(months[DECEMBER]).toEqual({ row: 0, activeReservations: 0 });
        expect(months[JANUARY]!.row).toBe(months[JANUARY]!.activeReservations);
      });

      /*
       * A model call whose transaction is still open when the first budget of the month is
       * approved. Its usage must count against that budget once it commits: usage is recorded
       * in a row of its own, so no ordering between the call and the approval can lose it.
       */
      it('counts a model call that overlaps the first approval of the month', async () => {
        const clock = fixedClock('2026-12-10T18:00:00.000Z');
        const { ctx } = await createTestWorkspace({ now: clock.now });
        let entered: () => void = () => undefined;
        const inside = new Promise<void>((resolve) => (entered = resolve));
        let finish: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (finish = resolve));

        // A model call logs its request and adds its spend in one transaction (2 cents of usage).
        const modelCall = ctx.db(async (tx) => {
          await tx.insert(aiRequests).values({
            id: newId('aiRequest'),
            workspaceId: ctx.workspaceId,
            provider: 'simulator',
            model: 'sim-1',
            purpose: 'script.draft',
            durationMs: 5,
            status: 'ok',
            costMicros: 20_000,
            createdAt: clock.now(),
          });
          const counted = await recordAiSpend(ctx, 20_000);
          entered();
          await gate; // the commit is a moment away
          return counted;
        });
        try {
          await inside;
          await approveBudget(ctx, { period: DECEMBER, capMinor: 1000, fixedMinor: 0 });
        } finally {
          finish();
          await modelCall;
        }
        expect((await getBudgetSummary(ctx))?.aiMinor).toBe(2);
      });
    }
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
