import { and, asc, desc, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { rowsOf, type Tx } from '@/db/client';
import { activityLog, aiUsage, budgets, campaigns, costReservations, jobs, ledgerEntries } from '@/db/schema';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { MAX_MINOR_AMOUNT, formatMoney, isMinorAmount } from '@/lib/money';
import { MINUTE, formatPeriod, isPeriod, periodOf } from '@/lib/time';
import { activityValues, logActivity } from './activity';
import { upsertAttention } from './attention';
import { actorLabel, assertCanWrite, requireRole, type Ctx } from './context';

type BudgetRow = typeof budgets.$inferSelect;
/** A month's budget together with the model usage recorded for that month. */
export type Budget = BudgetRow & { aiSpendMicros: number };
export type CostReservation = typeof costReservations.$inferSelect;

/** How long a finished job may leave its reservation unsettled before new work is held. */
export const MISSING_BILL_GRACE_MS = 15 * MINUTE;

/** Largest model usage one call may report: a million currency units, in micro-units. */
export const MAX_AI_SPEND_MICROS = 1_000_000_000_000;

const FINISHED_JOB_STATUSES = ['succeeded', 'failed', 'cancelled'] as const;
const INT4_MAX = 2_147_483_647;

/** Who is writing, for code that works on a transaction it was handed instead of on `ctx.db`. */
type Writer = Pick<Ctx, 'workspaceId' | 'actor' | 'now'>;

/** Model usage counts against the cap in whole minor units, rounded up. */
function aiMinorOf(aiSpendMicros: number): number {
  return Math.ceil(aiSpendMicros / 10_000);
}

/** The same figure inside a statement on `budgets`, read from the month's usage row. */
const AI_MINOR_SQL = sql`ceil(coalesce((
  select ${aiUsage.spendMicros} from ${aiUsage}
  where ${aiUsage.workspaceId} = ${budgets.workspaceId} and ${aiUsage.period} = ${budgets.period}
), 0) / 10000.0)`;

function committedMinor(b: Pick<Budget, 'fixedMinor' | 'reservedMinor' | 'spentMinor' | 'aiSpendMicros'>): number {
  return b.fixedMinor + b.reservedMinor + b.spentMinor + aiMinorOf(b.aiSpendMicros);
}

function availableMinor(b: Budget | null): number {
  return b ? Math.max(0, b.capMinor - committedMinor(b)) : 0;
}

function currentPeriod(ctx: Pick<Ctx, 'now' | 'workspace'>): string {
  return periodOf(ctx.now(), ctx.workspace.settings.timezone);
}

async function aiSpendMicrosOf(tx: Tx, workspaceId: string, period: string): Promise<number> {
  const [usage] = await tx
    .select({ micros: aiUsage.spendMicros })
    .from(aiUsage)
    .where(and(eq(aiUsage.workspaceId, workspaceId), eq(aiUsage.period, period)))
    .limit(1);
  return Number(usage?.micros ?? 0);
}

async function withUsage(tx: Tx, row: BudgetRow): Promise<Budget> {
  return { ...row, aiSpendMicros: await aiSpendMicrosOf(tx, row.workspaceId, row.period) };
}

/* ───────────── budget ───────────── */

export interface BudgetSummary {
  budgetId: string;
  period: string;
  currency: string;
  /** Hard ceiling on the costs the app can authorize this month. */
  capMinor: number;
  fixedMinor: number;
  /** Maximum cost of work that has started but not yet reported its bill. */
  reservedMinor: number;
  /** Settled production cost. */
  spentMinor: number;
  /** Model usage, rounded up to whole minor units. */
  aiMinor: number;
  /** What can still be reserved. Never negative. */
  availableMinor: number;
  /** Recorded cost above the cap (a bill above its quote, or model usage). Zero normally. */
  overMinor: number;
}

function summarize(b: Budget): BudgetSummary {
  const committed = committedMinor(b);
  return {
    budgetId: b.id,
    period: b.period,
    currency: b.currency,
    capMinor: b.capMinor,
    fixedMinor: b.fixedMinor,
    reservedMinor: b.reservedMinor,
    spentMinor: b.spentMinor,
    aiMinor: aiMinorOf(b.aiSpendMicros),
    availableMinor: Math.max(0, b.capMinor - committed),
    overMinor: Math.max(0, committed - b.capMinor),
  };
}

/**
 * Approve the operating limit for one month. Owner only. A month has no budget until this is
 * called for it ("A future month requires its own budget"), and nothing can be reserved before.
 * Approving again changes the limit, but never below what is already committed. Model usage
 * recorded for the month before it was approved counts from the start (see `recordAiSpend`).
 * Also posts the month's shared tools to the ledger, once.
 */
export async function approveBudget(
  ctx: Ctx,
  input: { period: string; capMinor: number; fixedMinor: number },
): Promise<BudgetSummary> {
  requireRole(ctx, 'owner');
  if (!isPeriod(input.period)) throw new ValidationError('Use a month like 2026-12.');
  if (!isMinorAmount(input.capMinor) || !isMinorAmount(input.fixedMinor)) {
    throw new ValidationError(
      `Budget amounts must be whole, non-negative amounts in minor units, at most ${MAX_MINOR_AMOUNT.toLocaleString('en-US')}.`,
    );
  }
  if (input.fixedMinor > input.capMinor) {
    throw new ValidationError('Fixed tools cannot exceed the monthly limit.');
  }
  const { currency } = ctx.workspace.settings;
  const now = ctx.now();

  return ctx.db(async (tx) => {
    const [before] = await tx
      .select()
      .from(budgets)
      .where(and(eq(budgets.workspaceId, ctx.workspaceId), eq(budgets.period, input.period)))
      .limit(1);

    const [row] = await tx
      .insert(budgets)
      .values({
        id: newId('budget'),
        workspaceId: ctx.workspaceId,
        period: input.period,
        currency,
        capMinor: input.capMinor,
        fixedMinor: input.fixedMinor,
        approvedBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [budgets.workspaceId, budgets.period],
        set: {
          capMinor: sql`excluded.cap_minor`,
          fixedMinor: sql`excluded.fixed_minor`,
          approvedBy: sql`excluded.approved_by`,
          updatedAt: sql`excluded.updated_at`,
        },
        // Lowering the limit below work that is already reserved or paid for is refused.
        setWhere: sql`excluded.fixed_minor + ${budgets.reservedMinor} + ${budgets.spentMinor}
          + ${AI_MINOR_SQL} <= excluded.cap_minor`,
      })
      .returning();
    if (!row) {
      throw new ConflictError('That limit is below what is already reserved or spent this month.');
    }
    const budget = await withUsage(tx, row);

    // Shared tools are a common cost: allocated once per workspace per month (REQUIREMENTS L6).
    await tx
      .insert(ledgerEntries)
      .values({
        id: newId('ledgerEntry'),
        workspaceId: ctx.workspaceId,
        occurredAt: now,
        period: input.period,
        kind: 'shared_tools',
        amountMinor: -input.fixedMinor,
        currency: budget.currency,
        label: 'observed',
        allocationRule: 'once per workspace per month',
        memo: `Shared operating tools for ${formatPeriod(input.period)}`,
        dedupeKey: `shared_tools:${input.period}`,
        isDemo: ctx.workspace.isDemo,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: [ledgerEntries.workspaceId, ledgerEntries.dedupeKey],
        // Still one entry; it follows the commitment if the owner corrects it.
        set: { amountMinor: sql`excluded.amount_minor` },
      });

    await logActivity(ctx, {
      workflow: 'coordinator',
      action: before ? 'budget.changed' : 'budget.approved',
      subjectType: 'budget',
      subjectId: budget.id,
      summary: `${before ? 'Changed' : 'Approved'} the ${formatPeriod(input.period)} limit: ${formatMoney(
        budget.capMinor,
        budget.currency,
      )}, ${formatMoney(budget.fixedMinor, budget.currency)} fixed tools.`,
      detail: {
        period: input.period,
        capMinor: budget.capMinor,
        fixedMinor: budget.fixedMinor,
        previous: before ? { capMinor: before.capMinor, fixedMinor: before.fixedMinor } : null,
      },
    });
    return summarize(budget);
  });
}

/** The month's budget (default: the current month), or null when none has been approved. */
export async function getBudgetSummary(ctx: Ctx, period?: string): Promise<BudgetSummary | null> {
  const wanted = period ?? currentPeriod(ctx);
  return ctx.db(async (tx) => {
    const [row] = await tx
      .select()
      .from(budgets)
      .where(and(eq(budgets.workspaceId, ctx.workspaceId), eq(budgets.period, wanted)))
      .limit(1);
    return row ? summarize(await withUsage(tx, row)) : null;
  });
}

/* ───────────── reservations ───────────── */

export type BudgetHoldCode =
  | 'no_budget'
  | 'insufficient'
  | 'missing_quote'
  | 'missing_bill'
  | 'campaign_cap'
  /** The task's bill is already in. More paid work on it needs a reservation under a new task key. */
  | 'already_settled';

export interface BudgetHold {
  code: BudgetHoldCode;
  /** What could have been reserved instead (for `campaign_cap`: what the campaign has left). */
  availableMinor: number;
  message: string;
}

export interface ReserveInput {
  /**
   * Idempotency key of ONE piece of paid work, e.g. `render:<renderId>:<attempt>`. A key whose
   * reservation was settled is used up: work that will be billed again needs a new key.
   */
  taskKey: string;
  purpose: string;
  /** Maximum this work can cost. The amount held back until the bill arrives. */
  estimateMaxMinor: number;
  /** How the estimate was obtained (provider, unit price, units). Must not be empty. */
  quote: Record<string, unknown>;
  provider?: string | null;
  campaignId?: string | null;
  creativeId?: string | null;
  presenterId?: string | null;
  jobId?: string | null;
}

export type ReserveResult = { ok: true; reservation: CostReservation; created: boolean } | { ok: false; hold: BudgetHold };

async function lockBudget(tx: Tx, workspaceId: string, by: { period: string } | { id: string }): Promise<Budget | null> {
  const [row] = await tx
    .select()
    .from(budgets)
    .where(and(eq(budgets.workspaceId, workspaceId), 'id' in by ? eq(budgets.id, by.id) : eq(budgets.period, by.period)))
    .limit(1)
    .for('update');
  return row ? withUsage(tx, row) : null;
}

async function refuse(ctx: Ctx, input: ReserveInput, hold: BudgetHold): Promise<ReserveResult> {
  await logActivity(ctx, {
    workflow: 'coordinator',
    action: 'budget.hold',
    subjectType: 'cost_reservation',
    subjectId: input.taskKey,
    summary: `Budget hold for ${input.purpose}: ${hold.message}`,
    detail: {
      code: hold.code,
      taskKey: input.taskKey,
      estimateMaxMinor: input.estimateMaxMinor,
      availableMinor: hold.availableMinor,
    },
    campaignId: input.campaignId ?? null,
  });
  return { ok: false, hold };
}

/** What a campaign has reserved and spent so far: settled work at its bill, open work at its maximum. */
function campaignUsedSql(workspaceId: string, campaignId: string) {
  return sql`(
    select coalesce(sum(case when r.status = 'settled' then coalesce(r.actual_minor, 0) else r.estimate_max_minor end), 0)
    from cost_reservations r
    where r.workspace_id = ${workspaceId} and r.campaign_id = ${campaignId} and r.status in ('active', 'settled')
  )`;
}

/**
 * Reserve the maximum cost of a job before it starts (REQUIREMENTS B6, F4).
 *
 * Atomic: the month's budget row is locked, and one statement both enforces the limits (the
 * month's and the campaign's) and writes the reservation, so two jobs asking for the last $5
 * cannot both get it, whether they run in two transactions or side by side in one open scope.
 * Idempotent on `taskKey` while the work is unbilled: asking again returns the reservation
 * that is still held (a released one is reserved afresh). Once the task's bill is settled the
 * key is used up and asking again is refused with `already_settled`: a retry that will be
 * billed again is new paid work and must be budgeted under its own key.
 * Refusals are returned, not thrown.
 */
export async function reserveCost(ctx: Ctx, input: ReserveInput): Promise<ReserveResult> {
  assertCanWrite(ctx);
  if (!input.taskKey) throw new ValidationError('A cost reservation needs a task key.');
  const currency = ctx.workspace.settings.currency;
  const workspaceId = ctx.workspaceId;

  return ctx.db(async (tx) => {
    const now = ctx.now();
    const period = currentPeriod(ctx);

    // Locks are taken in one order everywhere: job, campaign, month, reservation.
    if (input.jobId) {
      // Shared with the queue's cancel: either this reservation exists when the job is
      // cancelled (and is released with it), or the cancellation is visible here.
      const [job] = await tx
        .select({ status: jobs.status, startedAt: jobs.startedAt })
        .from(jobs)
        .where(and(eq(jobs.id, input.jobId), eq(jobs.workspaceId, workspaceId)))
        .limit(1)
        .for('share');
      if (job && job.startedAt === null && (job.status === 'cancelled' || job.status === 'failed')) {
        throw new ConflictError('That job ended before it started, so nothing can be reserved for it.');
      }
    }
    // Reservations of one campaign take turns on its row, also across a change of month.
    const [campaign] = input.campaignId
      ? await tx
          .select({ capMinor: campaigns.budgetCapMinor })
          .from(campaigns)
          .where(and(eq(campaigns.workspaceId, workspaceId), eq(campaigns.id, input.campaignId)))
          .limit(1)
          .for('no key update')
      : [];
    // Reservations of one workspace and month take turns on this row. Everything read below
    // is therefore current.
    const budget = await lockBudget(tx, workspaceId, { period });

    const byTask = and(eq(costReservations.workspaceId, workspaceId), eq(costReservations.taskKey, input.taskKey));
    const [existing] = await tx.select().from(costReservations).where(byTask).limit(1);
    if (existing?.status === 'active') return { ok: true, reservation: existing, created: false };

    const available = availableMinor(budget);
    if (existing?.status === 'settled') {
      return refuse(ctx, input, {
        code: 'already_settled',
        availableMinor: available,
        message:
          `This work was already billed (${formatMoney(existing.actualMinor ?? 0, budget?.currency ?? currency)}). ` +
          'Another paid attempt needs a reservation of its own, under a new task key.',
      });
    }
    if (!isMinorAmount(input.estimateMaxMinor) || Object.keys(input.quote ?? {}).length === 0) {
      return refuse(ctx, input, {
        code: 'missing_quote',
        availableMinor: available,
        message: 'There is no usable quote for this work, so its cost cannot be reserved.',
      });
    }
    if (!budget) {
      return refuse(ctx, input, {
        code: 'no_budget',
        availableMinor: 0,
        message: `No budget has been approved for ${formatPeriod(period)}. Each month needs its own.`,
      });
    }

    const graceEnd = new Date(now.getTime() - MISSING_BILL_GRACE_MS);
    const [unbilled] = await tx
      .select({ id: costReservations.id, purpose: costReservations.purpose })
      .from(costReservations)
      .innerJoin(jobs, or(eq(jobs.id, costReservations.jobId), eq(jobs.costReservationId, costReservations.id)))
      .where(
        and(
          eq(costReservations.workspaceId, workspaceId),
          eq(costReservations.status, 'active'),
          eq(jobs.workspaceId, workspaceId),
          inArray(jobs.status, FINISHED_JOB_STATUSES),
          // A job that ended without ever starting cost nothing and owes no bill.
          isNotNull(jobs.startedAt),
          isNotNull(jobs.finishedAt),
          lt(jobs.finishedAt, graceEnd),
        ),
      )
      .orderBy(asc(costReservations.createdAt))
      .limit(1);
    if (unbilled) {
      return refuse(ctx, input, {
        code: 'missing_bill',
        availableMinor: available,
        message:
          `An earlier job (${unbilled.purpose}) finished without reporting its cost. ` +
          'New paid work waits until that bill is settled.',
      });
    }
    if (input.campaignId && !campaign) throw new NotFoundError('Campaign');
    const campaignCap = campaign?.capMinor ?? null;
    const amount = input.estimateMaxMinor;

    // One statement takes the amount from the month and writes the reservation, and it does
    // neither unless both limits hold as of this statement. Read-then-write would let two
    // reservations made side by side in one open scope both pass the same reading.
    const id = newId('costReservation');
    const withinCampaign =
      input.campaignId && campaignCap !== null
        ? sql`and ${campaignUsedSql(workspaceId, input.campaignId)} + ${amount}::int <= ${campaignCap}::int`
        : sql``;
    const [taken] = rowsOf<{ budget_id: string | null; reservation_id: string | null }>(
      await tx.execute(sql`
        with month as (
          update ${budgets}
          set reserved_minor = ${budgets.reservedMinor} + ${amount}::int, updated_at = ${now.toISOString()}::timestamptz
          where ${budgets.id} = ${budget.id} and ${budgets.workspaceId} = ${workspaceId}
            and ${budgets.fixedMinor} + ${budgets.reservedMinor} + ${budgets.spentMinor} + ${AI_MINOR_SQL} + ${amount}::int
                <= ${budgets.capMinor}
            ${withinCampaign}
          returning ${budgets.id} as id
        ), taken as (
          insert into cost_reservations as res (
            id, workspace_id, budget_id, task_key, purpose, provider, estimate_max_minor, actual_minor, status, quote,
            campaign_id, creative_id, presenter_id, job_id, created_by, created_at, settled_at
          )
          select ${id}::text, ${workspaceId}::text, month.id, ${input.taskKey}::text, ${input.purpose}::text,
            ${input.provider ?? null}::text, ${amount}::int, null, 'active', ${JSON.stringify(input.quote)}::jsonb,
            ${input.campaignId ?? null}::text, ${input.creativeId ?? null}::text, ${input.presenterId ?? null}::text,
            ${input.jobId ?? null}::text, ${actorLabel(ctx)}::text, ${now.toISOString()}::timestamptz, null
          from month
          on conflict (workspace_id, task_key) do update set
            budget_id = excluded.budget_id, purpose = excluded.purpose, provider = excluded.provider,
            estimate_max_minor = excluded.estimate_max_minor, actual_minor = null, status = 'active',
            quote = excluded.quote, campaign_id = excluded.campaign_id, creative_id = excluded.creative_id,
            presenter_id = excluded.presenter_id, job_id = excluded.job_id, created_by = excluded.created_by,
            created_at = excluded.created_at, settled_at = null
          -- Only a released reservation may be taken again; an active or settled one stands.
          where res.status = 'released'
          returning res.id as id
        )
        select (select id from month) as budget_id, (select id from taken) as reservation_id
      `),
    );

    if (!taken?.budget_id) {
      // Say which limit it was, from figures read after the refusal.
      const fresh = (await lockBudget(tx, workspaceId, { id: budget.id })) ?? budget;
      if (input.campaignId && campaignCap !== null) {
        const [used] = rowsOf<{ minor: number | string }>(
          await tx.execute(sql`select ${campaignUsedSql(workspaceId, input.campaignId)} as minor`),
        );
        const usedMinor = Number(used?.minor ?? 0);
        if (usedMinor + amount > campaignCap) {
          const left = Math.max(0, campaignCap - usedMinor);
          return refuse(ctx, input, {
            code: 'campaign_cap',
            availableMinor: Math.min(left, availableMinor(fresh)),
            message:
              `This campaign has ${formatMoney(left, currency)} left of its ${formatMoney(campaignCap, currency)} limit; ` +
              `the work needs up to ${formatMoney(amount, currency)}.`,
          });
        }
      }
      return refuse(ctx, input, {
        code: 'insufficient',
        availableMinor: availableMinor(fresh),
        message:
          `${formatMoney(availableMinor(fresh), budget.currency)} is left this month; ` +
          `the work needs up to ${formatMoney(amount, budget.currency)}.`,
      });
    }

    if (!taken.reservation_id) {
      // The same task was reserved at the same moment (another month's budget, or a second
      // call in this scope). Give the amount back and answer for that reservation.
      await tx
        .update(budgets)
        .set({ reservedMinor: sql`${budgets.reservedMinor} - ${amount}` })
        .where(eq(budgets.id, budget.id));
      const [winner] = await tx.select().from(costReservations).where(byTask).limit(1);
      if (winner?.status === 'active') return { ok: true, reservation: winner, created: false };
      throw new ConflictError('The reservation changed while it was being made. Try again.');
    }

    const [reservation] = await tx.select().from(costReservations).where(eq(costReservations.id, taken.reservation_id)).limit(1);
    if (!reservation) throw new Error(`Cost reservation ${taken.reservation_id} disappeared while it was being made.`);
    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'budget.reserved',
      subjectType: 'cost_reservation',
      subjectId: reservation.id,
      summary: `Reserved up to ${formatMoney(reservation.estimateMaxMinor, budget.currency)} for ${reservation.purpose}.`,
      detail: { taskKey: reservation.taskKey, estimateMaxMinor: reservation.estimateMaxMinor, period: budget.period },
      campaignId: reservation.campaignId,
    });
    return { ok: true, reservation, created: true };
  });
}

/**
 * Lock a reservation together with the month it belongs to: the month first, then the
 * reservation, as `reserveCost` does. A released reservation can be taken again under a new
 * month while this waits for the old one, so the month is checked again once the reservation
 * is locked (from then on it cannot move) and the right one is locked instead.
 */
async function lockReservation(
  tx: Tx,
  workspaceId: string,
  reservationId: string,
): Promise<{ budget: Budget; reservation: CostReservation }> {
  const mine = and(eq(costReservations.workspaceId, workspaceId), eq(costReservations.id, reservationId));
  const [peek] = await tx.select({ budgetId: costReservations.budgetId }).from(costReservations).where(mine).limit(1);
  if (!peek) throw new NotFoundError('Cost reservation');
  let budget = await lockBudget(tx, workspaceId, { id: peek.budgetId });
  const [reservation] = await tx.select().from(costReservations).where(mine).limit(1).for('update');
  if (!reservation) throw new NotFoundError('Cost reservation');
  if (budget?.id !== reservation.budgetId) budget = await lockBudget(tx, workspaceId, { id: reservation.budgetId });
  if (!budget) throw new NotFoundError('Cost reservation');
  return { budget, reservation };
}

/**
 * Settle a reservation against the ACTUAL cost: reserved → spent, and the production cost is
 * posted to the ledger. Call it whether the job succeeded or failed; a failed render that cost
 * money is still a cost (REQUIREMENTS R2). Settling again with the same amount changes
 * nothing; a different amount is a second bill and is refused with ConflictError, because
 * one reservation covers one bill (reserve further paid work under a new task key).
 *
 * The actual cost may be below the estimate (the difference is freed) or above it (recorded
 * in full, and the owner is told, because spend above its quote is unexplained).
 * A zero bill posts no ledger entry.
 */
export async function settleCost(
  ctx: Ctx,
  reservationId: string,
  input: { actualMinor: number; memo?: string },
): Promise<CostReservation> {
  assertCanWrite(ctx);
  if (!isMinorAmount(input.actualMinor)) {
    throw new ValidationError(
      `The actual cost must be a whole, non-negative amount in minor units, at most ${MAX_MINOR_AMOUNT.toLocaleString('en-US')}.`,
    );
  }
  const now = ctx.now();
  const mine = and(eq(costReservations.workspaceId, ctx.workspaceId), eq(costReservations.id, reservationId));

  return ctx.db(async (tx) => {
    const { budget, reservation } = await lockReservation(tx, ctx.workspaceId, reservationId);
    const sameBill = (settled: CostReservation): CostReservation => {
      if (settled.actualMinor === input.actualMinor) return settled;
      throw new ConflictError(
        `This cost was already settled at ${formatMoney(settled.actualMinor ?? 0, budget.currency)}. ` +
          'A further bill needs a reservation of its own.',
        { actualMinor: settled.actualMinor },
      );
    };
    if (reservation.status === 'settled') return sameBill(reservation);
    if (budget.spentMinor + input.actualMinor > INT4_MAX) {
      throw new ValidationError('That bill would take the month beyond what the ledger can hold.');
    }

    // Claim the transition first. Only the call that moves the reservation out of the state it
    // was read in moves money, also when two calls share one open scope and its row locks.
    const [settled] = await tx
      .update(costReservations)
      .set({ status: 'settled', actualMinor: input.actualMinor, settledAt: now })
      .where(and(mine, eq(costReservations.status, reservation.status)))
      .returning();
    if (!settled) {
      const [current] = await tx.select().from(costReservations).where(mine).limit(1);
      if (current?.status === 'settled') return sameBill(current);
      throw new ConflictError('The reservation changed while it was being settled. Try again.');
    }

    // A bill for a reservation that was released has nothing left to draw down; it is still spend.
    const heldBack = reservation.status === 'active' ? reservation.estimateMaxMinor : 0;
    await tx
      .update(budgets)
      .set({
        reservedMinor: sql`${budgets.reservedMinor} - ${heldBack}`,
        spentMinor: sql`${budgets.spentMinor} + ${input.actualMinor}`,
        updatedAt: now,
      })
      .where(eq(budgets.id, budget.id));

    if (input.actualMinor > 0) {
      await tx
        .insert(ledgerEntries)
        .values({
          id: newId('ledgerEntry'),
          workspaceId: ctx.workspaceId,
          occurredAt: now,
          // The month whose budget paid for it, so the ledger and the budget reconcile.
          period: budget.period,
          kind: 'production',
          amountMinor: -input.actualMinor,
          currency: budget.currency,
          label: 'observed',
          campaignId: reservation.campaignId,
          creativeId: reservation.creativeId,
          presenterId: reservation.presenterId,
          jobId: reservation.jobId,
          memo: input.memo ?? reservation.purpose,
          dedupeKey: `reservation:${reservation.id}`,
          isDemo: ctx.workspace.isDemo,
          createdAt: now,
        })
        .onConflictDoNothing({ target: [ledgerEntries.workspaceId, ledgerEntries.dedupeKey] });
    }

    await logActivity(ctx, {
      workflow: 'coordinator',
      action: 'budget.settled',
      subjectType: 'cost_reservation',
      subjectId: reservation.id,
      summary:
        `Settled ${reservation.purpose}: ${formatMoney(input.actualMinor, budget.currency)} ` +
        `of up to ${formatMoney(reservation.estimateMaxMinor, budget.currency)} reserved.`,
      detail: { taskKey: reservation.taskKey, estimateMaxMinor: reservation.estimateMaxMinor, actualMinor: input.actualMinor },
      campaignId: reservation.campaignId,
    });

    const unquoted = reservation.status === 'released' ? input.actualMinor : input.actualMinor - reservation.estimateMaxMinor;
    if (unquoted > 0) {
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'unexplained_spend',
        title: 'Spend above its quote',
        body:
          `${reservation.purpose} cost ${formatMoney(input.actualMinor, budget.currency)}, ` +
          `${formatMoney(unquoted, budget.currency)} more than was reserved for it. The full amount is in the ledger. ` +
          'Check the provider bill before starting more paid work.',
        actionLabel: 'Review budget',
        actionHref: '/app/budget',
        dedupeKey: `unexplained_spend:${reservation.id}`,
        subjectType: 'cost_reservation',
        subjectId: reservation.id,
        campaignId: reservation.campaignId,
      });
    }
    return settled;
  });
}

/** `releaseReservation` on a transaction the caller already holds, in whichever scope. */
async function releaseIn(tx: Tx, who: Writer, reservationId: string, reason: string): Promise<CostReservation> {
  const now = who.now();
  const mine = and(eq(costReservations.workspaceId, who.workspaceId), eq(costReservations.id, reservationId));
  const { budget, reservation } = await lockReservation(tx, who.workspaceId, reservationId);
  const settledAlready = () => new ConflictError('This cost was already settled and cannot be released.');
  if (reservation.status === 'released') return reservation;
  if (reservation.status === 'settled') throw settledAlready();

  // As in settleCost: the call that makes the transition is the one that gives the money back.
  const [released] = await tx
    .update(costReservations)
    .set({ status: 'released', settledAt: now })
    .where(and(mine, eq(costReservations.status, 'active')))
    .returning();
  if (!released) {
    const [current] = await tx.select().from(costReservations).where(mine).limit(1);
    if (current?.status === 'released') return current;
    throw settledAlready();
  }
  await tx
    .update(budgets)
    .set({ reservedMinor: sql`${budgets.reservedMinor} - ${reservation.estimateMaxMinor}`, updatedAt: now })
    .where(eq(budgets.id, budget.id));
  await tx.insert(activityLog).values(
    activityValues(who, {
      workflow: 'coordinator',
      action: 'budget.released',
      subjectType: 'cost_reservation',
      subjectId: reservation.id,
      summary: `Released ${formatMoney(reservation.estimateMaxMinor, budget.currency)} reserved for ${reservation.purpose}: ${reason}`,
      detail: { taskKey: reservation.taskKey, estimateMaxMinor: reservation.estimateMaxMinor, reason },
      campaignId: reservation.campaignId,
    }),
  );
  return released;
}

/**
 * Free a reservation whose work incurred no cost (blocked before it started, cancelled, or
 * failed for free). Idempotent. A settled reservation cannot be released.
 */
export async function releaseReservation(ctx: Ctx, reservationId: string, reason: string): Promise<CostReservation> {
  assertCanWrite(ctx);
  return ctx.db((tx) => releaseIn(tx, ctx, reservationId, reason));
}

/**
 * Give back what is still reserved for jobs that ended without ever starting: their handler
 * never ran, so there is no bill to wait for and nobody else to release the money. A
 * reservation belongs to a job through `reservation.jobId` or `job.costReservationId`.
 * Only for the job queue, on the transaction that ends the jobs.
 */
export async function releaseCostsOfUnstartedJobs(
  tx: Tx,
  who: Writer,
  ended: { id: string; costReservationId: string | null }[],
  reason: string,
): Promise<CostReservation[]> {
  if (ended.length === 0) return [];
  const handed = ended.flatMap((job) => (job.costReservationId ? [job.costReservationId] : []));
  const held = await tx
    .select({ id: costReservations.id })
    .from(costReservations)
    .where(
      and(
        eq(costReservations.workspaceId, who.workspaceId),
        eq(costReservations.status, 'active'),
        or(
          inArray(
            costReservations.jobId,
            ended.map((job) => job.id),
          ),
          ...(handed.length > 0 ? [inArray(costReservations.id, handed)] : []),
        ),
      ),
    )
    // A fixed order, so two bulk cancellations cannot lock the same months crosswise.
    .orderBy(asc(costReservations.budgetId), asc(costReservations.id));
  const released: CostReservation[] = [];
  for (const { id } of held) released.push(await releaseIn(tx, who, id, reason));
  return released;
}

/**
 * Add model usage (millionths of the currency unit) to the current month, atomically. Usage
 * is always recorded: before the month's budget is approved (it then counts from the moment
 * of approval on), and when it takes the month over its limit (`reserveCost` then refuses new
 * work). The usage row is separate from the budget, so no ordering between a model call and
 * an approval can lose it.
 */
export async function recordAiSpend(ctx: Ctx, micros: number): Promise<void> {
  if (!Number.isSafeInteger(micros) || micros < 0 || micros > MAX_AI_SPEND_MICROS) {
    throw new ValidationError('Model usage must be a whole, non-negative number of micro-units within reason.');
  }
  if (micros === 0) return;
  const now = ctx.now();
  await ctx.db((tx) =>
    tx
      .insert(aiUsage)
      .values({ workspaceId: ctx.workspaceId, period: currentPeriod(ctx), spendMicros: micros, updatedAt: now })
      .onConflictDoUpdate({
        target: [aiUsage.workspaceId, aiUsage.period],
        set: { spendMicros: sql`${aiUsage.spendMicros} + excluded.spend_micros`, updatedAt: sql`excluded.updated_at` },
      }),
  );
}

/** Reservations made against one month's budget (default: the current month), newest first. */
export async function listReservations(ctx: Ctx, period?: string): Promise<CostReservation[]> {
  requireRole(ctx, 'viewer');
  const wanted = period ?? currentPeriod(ctx);
  const rows = await ctx.db((tx) =>
    tx
      .select({ reservation: costReservations })
      .from(costReservations)
      .innerJoin(budgets, eq(budgets.id, costReservations.budgetId))
      .where(
        and(
          eq(costReservations.workspaceId, ctx.workspaceId),
          eq(budgets.workspaceId, ctx.workspaceId),
          eq(budgets.period, wanted),
        ),
      )
      .orderBy(desc(costReservations.createdAt), desc(costReservations.id)),
  );
  return rows.map((row) => row.reservation);
}
