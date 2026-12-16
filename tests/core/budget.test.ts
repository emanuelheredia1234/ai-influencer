import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { campaigns, costReservations, ledgerEntries, products } from '@/db/schema';
import { ConflictError, ForbiddenError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { MINUTE } from '@/lib/time';
import { listActivity } from '@/server/core/activity';
import { listAttention } from '@/server/core/attention';
import {
  approveBudget,
  getBudgetSummary,
  listReservations,
  recordAiSpend,
  releaseReservation,
  reserveCost,
  settleCost,
  type ReserveInput,
} from '@/server/core/budget';
import type { Ctx } from '@/server/core/context';
import { enqueueJob, registerJobHandler, runPendingJobs } from '@/server/core/jobs';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asPublic, asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

const PERIOD = '2026-12';
const quote = { provider: 'ffmpeg-local', unitMinor: 250, units: 1 };

function request(taskKey: string, estimateMaxMinor: number, extra: Partial<ReserveInput> = {}): ReserveInput {
  return { taskKey, purpose: `render ${taskKey}`, estimateMaxMinor, quote, ...extra };
}

/** A workspace in December 2026 with an approved budget. */
async function withBudget(capMinor: number, fixedMinor = 0) {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  await approveBudget(ws.ctx, { period: PERIOD, capMinor, fixedMinor });
  return { ...ws, clock };
}

async function ledger(ctx: Ctx, kind: 'production' | 'shared_tools') {
  return ctx.db((tx) =>
    tx
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.kind, kind))),
  );
}

async function createCampaign(ctx: Ctx, budgetCapMinor: number | null): Promise<string> {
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
      budgetCapMinor,
      createdBy: 'test',
    });
  });
  return campaignId;
}

function suite(label: string, postgres: boolean) {
  describe(`budget (${label})`, () => {
    useTestDb({ postgres });

    it('has no budget until an owner approves the month', async () => {
      const clock = fixedClock('2026-12-10T18:00:00.000Z');
      const { ctx } = await createTestWorkspace({ now: clock.now });

      expect(await getBudgetSummary(ctx)).toBeNull();
      const refused = await reserveCost(ctx, request('render:early', 250));
      expect(refused).toMatchObject({ ok: false, hold: { code: 'no_budget', availableMinor: 0 } });

      await expect(
        approveBudget(asRole(ctx, 'editor'), { period: PERIOD, capMinor: 9900, fixedMinor: 3000 }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(approveBudget(ctx, { period: '2026-13', capMinor: 9900, fixedMinor: 0 })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(approveBudget(ctx, { period: PERIOD, capMinor: 100, fixedMinor: 200 })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(approveBudget(ctx, { period: PERIOD, capMinor: 99.5, fixedMinor: 0 })).rejects.toBeInstanceOf(ValidationError);

      const summary = await approveBudget(ctx, { period: PERIOD, capMinor: 9900, fixedMinor: 3000 });
      expect(summary).toMatchObject({
        period: PERIOD,
        currency: 'USD',
        capMinor: 9900,
        fixedMinor: 3000,
        reservedMinor: 0,
        spentMinor: 0,
        aiMinor: 0,
        availableMinor: 6900,
        overMinor: 0,
      });
      expect((await reserveCost(ctx, request('render:early', 250))).ok).toBe(true);
    });

    it('requires a new budget for a future month', async () => {
      const { ctx, clock } = await withBudget(9900, 3000);
      expect((await reserveCost(ctx, request('render:dec', 250))).ok).toBe(true);

      clock.set('2027-01-03T18:00:00.000Z');
      expect(await getBudgetSummary(ctx)).toBeNull();
      const january = await reserveCost(ctx, request('render:jan', 250));
      expect(january).toMatchObject({ ok: false, hold: { code: 'no_budget' } });

      // December is still there, and a task reserved then is still reserved.
      expect((await getBudgetSummary(ctx, PERIOD))?.reservedMinor).toBe(250);
      const again = await reserveCost(ctx, request('render:dec', 250));
      expect(again).toMatchObject({ ok: true, created: false });
    });

    it('reproduces the blueprint tiles: $99 limit, $30 tools, 12 clips, $39 uncommitted', async () => {
      const { ctx } = await withBudget(9900, 3000);
      for (let clip = 1; clip <= 12; clip++) {
        const result = await reserveCost(ctx, request(`render:clip-${clip}`, 250));
        expect(result.ok).toBe(true);
      }
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 3000, availableMinor: 3900 });
      expect(await listReservations(ctx)).toHaveLength(12);
    });

    it('posts the shared tools ledger entry once per month', async () => {
      const { ctx } = await withBudget(9900, 3000);
      await approveBudget(ctx, { period: PERIOD, capMinor: 12000, fixedMinor: 3000 });
      let entries = await ledger(ctx, 'shared_tools');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        amountMinor: -3000,
        period: PERIOD,
        dedupeKey: `shared_tools:${PERIOD}`,
        allocationRule: 'once per workspace per month',
        currency: 'USD',
      });

      // A corrected commitment changes the one entry instead of adding another.
      await approveBudget(ctx, { period: PERIOD, capMinor: 12000, fixedMinor: 4000 });
      entries = await ledger(ctx, 'shared_tools');
      expect(entries.map((e) => e.amountMinor)).toEqual([-4000]);
      expect(await getBudgetSummary(ctx)).toMatchObject({ capMinor: 12000, fixedMinor: 4000, availableMinor: 8000 });
    });

    it('F4: two jobs each request the last $5 — one reservation, one budget hold, never below zero', async () => {
      const { ctx } = await withBudget(3500, 3000);
      expect((await getBudgetSummary(ctx))?.availableMinor).toBe(500);

      // Two independent transactions racing for the same balance.
      const results = await Promise.all([reserveCost(ctx, request('render:a', 500)), reserveCost(ctx, request('render:b', 500))]);

      const granted = results.filter((r) => r.ok);
      const held = results.filter((r) => !r.ok);
      expect(granted).toHaveLength(1);
      expect(held).toHaveLength(1);
      expect(held[0]).toMatchObject({ ok: false, hold: { code: 'insufficient', availableMinor: 0 } });

      const summary = await getBudgetSummary(ctx);
      expect(summary).toMatchObject({ reservedMinor: 500, availableMinor: 0, overMinor: 0 });
      expect(summary!.fixedMinor + summary!.reservedMinor + summary!.spentMinor + summary!.aiMinor).toBeLessThanOrEqual(
        summary!.capMinor,
      );
      expect(await listReservations(ctx)).toHaveLength(1);

      const trail = await listActivity(ctx, { workflow: 'coordinator' });
      expect(trail.filter((a) => a.action === 'budget.hold')).toHaveLength(1);
      expect(trail.filter((a) => a.action === 'budget.reserved')).toHaveLength(1);
    });

    it('F4 under load: many concurrent requests never overdraw the balance', async () => {
      const { ctx } = await withBudget(1000);
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => reserveCost(ctx, request(`render:load-${i}`, 300))));
      expect(results.filter((r) => r.ok)).toHaveLength(3);
      for (const refused of results.filter((r) => !r.ok)) {
        expect(refused).toMatchObject({ hold: { code: 'insufficient' } });
        if (!refused.ok) expect(refused.hold.availableMinor).toBeGreaterThanOrEqual(0);
      }
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 900, availableMinor: 100 });
    });

    it('is idempotent on the task key, also when the same task is reserved concurrently', async () => {
      const { ctx } = await withBudget(1000);
      const first = await reserveCost(ctx, request('render:same', 400));
      const second = await reserveCost(ctx, request('render:same', 400));
      expect(first).toMatchObject({ ok: true, created: true });
      expect(second).toMatchObject({ ok: true, created: false });
      if (first.ok && second.ok) expect(second.reservation.id).toBe(first.reservation.id);
      expect((await getBudgetSummary(ctx))?.reservedMinor).toBe(400);

      const racing = await Promise.all([
        reserveCost(ctx, request('render:race', 300)),
        reserveCost(ctx, request('render:race', 300)),
      ]);
      expect(racing.every((r) => r.ok)).toBe(true);
      expect(racing.filter((r) => r.ok && r.created)).toHaveLength(1);
      expect(new Set(racing.map((r) => (r.ok ? r.reservation.id : 'refused'))).size).toBe(1);
      expect((await getBudgetSummary(ctx))?.reservedMinor).toBe(700);
    });

    it('refuses a missing quote without touching the balance', async () => {
      const { ctx } = await withBudget(1000);
      const cases: ReserveInput[] = [
        request('q:empty', 250, { quote: {} }),
        request('q:negative', -1),
        request('q:fraction', 2.5),
        request('q:nan', Number.NaN),
      ];
      for (const input of cases) {
        expect(await reserveCost(ctx, input)).toMatchObject({ ok: false, hold: { code: 'missing_quote', availableMinor: 1000 } });
      }
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, availableMinor: 1000 });
      expect(await listReservations(ctx)).toHaveLength(0);
      await expect(reserveCost(asPublic(ctx), request('q:public', 250))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('settles against the actual cost: lower frees the difference', async () => {
      const { ctx } = await withBudget(1000);
      const campaignId = await createCampaign(ctx, null);
      const reserved = await reserveCost(
        ctx,
        request('render:low', 500, { campaignId, creativeId: 'crv_1', presenterId: 'pres_1' }),
      );
      if (!reserved.ok) throw new Error('expected a reservation');

      const settled = await settleCost(ctx, reserved.reservation.id, { actualMinor: 300, memo: 'Render B03' });
      expect(settled).toMatchObject({ status: 'settled', actualMinor: 300 });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 300, availableMinor: 700 });

      const entries = await ledger(ctx, 'production');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        amountMinor: -300,
        label: 'observed',
        period: PERIOD,
        dedupeKey: `reservation:${reserved.reservation.id}`,
        campaignId,
        creativeId: 'crv_1',
        presenterId: 'pres_1',
        memo: 'Render B03',
      });

      // Settling again with the same bill changes nothing. A different amount would be a second
      // bill, which one reservation cannot take: it is refused instead of being dropped.
      const again = await settleCost(ctx, reserved.reservation.id, { actualMinor: 300 });
      expect(again).toMatchObject({ id: reserved.reservation.id, actualMinor: 300 });
      await expect(settleCost(ctx, reserved.reservation.id, { actualMinor: 450 })).rejects.toBeInstanceOf(ConflictError);
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 300 });
      expect(await ledger(ctx, 'production')).toHaveLength(1);
      await expect(releaseReservation(ctx, reserved.reservation.id, 'too late')).rejects.toBeInstanceOf(ConflictError);
    });

    it('settles a cost above the estimate in full and tells the owner', async () => {
      const { ctx } = await withBudget(1000);
      const reserved = await reserveCost(ctx, request('render:high', 250));
      if (!reserved.ok) throw new Error('expected a reservation');

      await settleCost(ctx, reserved.reservation.id, { actualMinor: 400 });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 400, availableMinor: 600 });
      expect((await ledger(ctx, 'production')).map((e) => e.amountMinor)).toEqual([-400]);

      const queue = await listAttention(ctx);
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({ kind: 'held', code: 'unexplained_spend', subjectId: reserved.reservation.id });
      expect(queue[0]!.body).toContain('$1.50 more');
    });

    it('records spend that takes the month over its limit and then refuses new work', async () => {
      const { ctx } = await withBudget(500);
      const reserved = await reserveCost(ctx, request('render:over', 500));
      if (!reserved.ok) throw new Error('expected a reservation');
      await settleCost(ctx, reserved.reservation.id, { actualMinor: 650 });
      expect(await getBudgetSummary(ctx)).toMatchObject({ spentMinor: 650, availableMinor: 0, overMinor: 150 });
      expect(await reserveCost(ctx, request('render:next', 1))).toMatchObject({
        ok: false,
        hold: { code: 'insufficient', availableMinor: 0 },
      });
    });

    it('settles a zero bill without a ledger entry', async () => {
      const { ctx } = await withBudget(1000);
      const reserved = await reserveCost(ctx, request('render:free', 250));
      if (!reserved.ok) throw new Error('expected a reservation');
      const settled = await settleCost(ctx, reserved.reservation.id, { actualMinor: 0 });
      expect(settled).toMatchObject({ status: 'settled', actualMinor: 0 });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 0, availableMinor: 1000 });
      expect(await ledger(ctx, 'production')).toHaveLength(0);
      expect(await listAttention(ctx)).toHaveLength(0);
      await expect(settleCost(ctx, reserved.reservation.id, { actualMinor: -5 })).rejects.toBeInstanceOf(ValidationError);
    });

    it('keeps the actual cost of a job that failed', async () => {
      const { ctx, clock } = await withBudget(1000);
      registerJobHandler('test.render_crash', async () => ({ status: 'failed', error: 'encoder crashed' }));
      const { job } = await enqueueJob(ctx, { type: 'test.render_crash', taskKey: 'render:crash', category: 'marketing' });
      const reserved = await reserveCost(ctx, request('render:crash', 250, { jobId: job.id }));
      if (!reserved.ok) throw new Error('expected a reservation');

      expect(await runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId })).toBe(1);
      await settleCost(ctx, reserved.reservation.id, { actualMinor: 120 });

      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, spentMinor: 120 });
      const entries = await ledger(ctx, 'production');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ amountMinor: -120, jobId: job.id, kind: 'production' });
    });

    it('holds new work while a finished job has not reported its bill', async () => {
      const { ctx, clock } = await withBudget(1000);
      registerJobHandler('test.render_ok', async () => ({ status: 'succeeded' }));
      const { job } = await enqueueJob(ctx, { type: 'test.render_ok', taskKey: 'render:unbilled', category: 'marketing' });
      const first = await reserveCost(ctx, request('render:unbilled', 250, { jobId: job.id }));
      if (!first.ok) throw new Error('expected a reservation');
      await runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId });

      // Inside the grace period the bill may still be on its way.
      clock.advance(14 * MINUTE);
      const soon = await reserveCost(ctx, request('render:soon', 250));
      expect(soon.ok).toBe(true);

      clock.advance(2 * MINUTE);
      const late = await reserveCost(ctx, request('render:late', 250));
      expect(late).toMatchObject({ ok: false, hold: { code: 'missing_bill', availableMinor: 500 } });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 500 });

      // The task that owns the unsettled reservation can still look itself up.
      expect(await reserveCost(ctx, request('render:unbilled', 250, { jobId: job.id }))).toMatchObject({
        ok: true,
        created: false,
      });

      await settleCost(ctx, first.reservation.id, { actualMinor: 250 });
      expect((await reserveCost(ctx, request('render:late', 250))).ok).toBe(true);
    });

    it('enforces an optional per-campaign cap', async () => {
      const { ctx } = await withBudget(5000);
      const capped = await createCampaign(ctx, 500);
      const uncapped = await createCampaign(ctx, null);

      const first = await reserveCost(ctx, request('c:1', 300, { campaignId: capped }));
      if (!first.ok) throw new Error('expected a reservation');
      const second = await reserveCost(ctx, request('c:2', 300, { campaignId: capped }));
      expect(second).toMatchObject({ ok: false, hold: { code: 'campaign_cap', availableMinor: 200 } });
      expect((await reserveCost(ctx, request('c:other', 300, { campaignId: uncapped }))).ok).toBe(true);
      expect((await reserveCost(ctx, request('c:exact', 200, { campaignId: capped }))).ok).toBe(true);

      // Settling below the estimate gives the campaign room again: 100 + 200 + 200 = 500.
      await settleCost(ctx, first.reservation.id, { actualMinor: 100 });
      expect((await reserveCost(ctx, request('c:3', 200, { campaignId: capped }))).ok).toBe(true);
      expect(await reserveCost(ctx, request('c:4', 1, { campaignId: capped }))).toMatchObject({
        ok: false,
        hold: { code: 'campaign_cap', availableMinor: 0 },
      });
    });

    it('never lets two concurrent requests exceed a campaign cap', async () => {
      const { ctx } = await withBudget(5000);
      const capped = await createCampaign(ctx, 500);
      const results = await Promise.all([
        reserveCost(ctx, request('cc:1', 300, { campaignId: capped })),
        reserveCost(ctx, request('cc:2', 300, { campaignId: capped })),
        reserveCost(ctx, request('cc:3', 300, { campaignId: capped })),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok && r.hold.code === 'campaign_cap')).toHaveLength(2);
    });

    it('releases a reservation that cost nothing, and can reserve the task again', async () => {
      const { ctx } = await withBudget(500);
      const reserved = await reserveCost(ctx, request('render:blocked', 500));
      if (!reserved.ok) throw new Error('expected a reservation');
      expect((await getBudgetSummary(ctx))?.availableMinor).toBe(0);

      const released = await releaseReservation(ctx, reserved.reservation.id, 'blocked before it started');
      expect(released.status).toBe('released');
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 0, availableMinor: 500 });
      expect((await releaseReservation(ctx, reserved.reservation.id, 'again')).status).toBe('released');
      expect((await getBudgetSummary(ctx))?.reservedMinor).toBe(0);
      expect(await ledger(ctx, 'production')).toHaveLength(0);

      const again = await reserveCost(ctx, request('render:blocked', 400));
      expect(again).toMatchObject({
        ok: true,
        created: true,
        reservation: { id: reserved.reservation.id, status: 'active', estimateMaxMinor: 400 },
      });
      expect(await getBudgetSummary(ctx)).toMatchObject({ reservedMinor: 400, availableMinor: 100 });
      const rows = await ctx.db((tx) =>
        tx.select().from(costReservations).where(eq(costReservations.workspaceId, ctx.workspaceId)),
      );
      expect(rows).toHaveLength(1);
    });

    it('counts model usage against the cap, rounded up', async () => {
      const { ctx } = await withBudget(500);
      await recordAiSpend(ctx, 10_001);
      expect(await getBudgetSummary(ctx)).toMatchObject({ aiMinor: 2, availableMinor: 498 });
      expect(await reserveCost(ctx, request('render:499', 499))).toMatchObject({
        ok: false,
        hold: { code: 'insufficient', availableMinor: 498 },
      });
      expect((await reserveCost(ctx, request('render:498', 498))).ok).toBe(true);

      await Promise.all(Array.from({ length: 10 }, () => recordAiSpend(ctx, 1_000)));
      expect((await getBudgetSummary(ctx))?.aiMinor).toBe(3); // 20,001 micros
      await expect(recordAiSpend(ctx, -1)).rejects.toBeInstanceOf(ValidationError);
      await expect(recordAiSpend(ctx, 1.5)).rejects.toBeInstanceOf(ValidationError);
    });

    it('counts model usage from before the month was approved, in the month it happened', async () => {
      // America/Denver is UTC-7 in December: the month starts at 07:00 UTC on the 1st.
      const clock = fixedClock('2026-12-01T06:59:59.000Z');
      const { ctx } = await createTestWorkspace({ now: clock.now });
      await recordAiSpend(ctx, 900_000); // still November
      clock.set('2026-12-01T07:00:00.000Z');
      await recordAiSpend(ctx, 30_000);
      clock.set('2026-12-09T12:00:00.000Z');
      await recordAiSpend(ctx, 5_000);
      // Nothing is approved yet, so there is no budget to show, but the usage is on record.
      expect(await getBudgetSummary(ctx)).toBeNull();

      const summary = await approveBudget(ctx, { period: PERIOD, capMinor: 1000, fixedMinor: 0 });
      expect(summary).toMatchObject({ aiMinor: 4, availableMinor: 996 });
      // A limit below what the month has already used cannot be approved.
      await expect(approveBudget(ctx, { period: PERIOD, capMinor: 3, fixedMinor: 0 })).rejects.toBeInstanceOf(ConflictError);

      clock.set('2027-01-01T07:00:00.000Z');
      await recordAiSpend(ctx, 900_000); // January's
      expect(await getBudgetSummary(ctx, PERIOD)).toMatchObject({ aiMinor: 4 });
      expect(await approveBudget(ctx, { period: '2026-11', capMinor: 1000, fixedMinor: 0 })).toMatchObject({ aiMinor: 90 });
    });

    it('refuses to lower the limit below what is already committed', async () => {
      const { ctx } = await withBudget(1000, 100);
      expect((await reserveCost(ctx, request('render:commit', 600))).ok).toBe(true);
      await expect(approveBudget(ctx, { period: PERIOD, capMinor: 650, fixedMinor: 100 })).rejects.toBeInstanceOf(ConflictError);
      expect(await getBudgetSummary(ctx)).toMatchObject({ capMinor: 1000, availableMinor: 300 });
      expect(await approveBudget(ctx, { period: PERIOD, capMinor: 700, fixedMinor: 100 })).toMatchObject({
        capMinor: 700,
        availableMinor: 0,
      });
    });

    it('keeps one workspace out of another workspace budget', async () => {
      const a = await withBudget(1000);
      const b = await withBudget(300);
      const reserved = await reserveCost(a.ctx, request('render:mine', 600));
      if (!reserved.ok) throw new Error('expected a reservation');
      expect((await getBudgetSummary(b.ctx))?.availableMinor).toBe(300);
      await expect(settleCost(b.ctx, reserved.reservation.id, { actualMinor: 1 })).rejects.toThrow('not found');
      // The same task key in another workspace is a different task.
      expect(await reserveCost(b.ctx, request('render:mine', 300))).toMatchObject({ ok: true, created: true });
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
