/**
 * The retention sweep's built-in purges (REQUIREMENTS O8): the deletions the sweep was asked
 * to make itself, so the owner's retention rules are enforced from day one.
 *
 * Cross-domain writes, kept in this one file so the coupling is visible: these DELETE rows of
 * tables owned by traffic (`events`, `clicks`, `visitor_sessions`) and by the provider
 * simulators (`simulator_records`). They only ever delete rows older than the workspace's
 * cut-off, in that workspace's scope. When the owning domain registers its own purge under the
 * same name with `registerRetentionTask`, that one runs instead of the built-in one.
 *
 * Not built in: customer email addresses and stored payment bodies. Removing those means
 * redacting orders and payment events whose amounts must stay for the books, which only
 * commerce can do correctly; until commerce registers those purges, Settings says the two
 * rules are not enforced yet.
 */
import { and, eq, inArray, lt, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { clicks, events, simulatorRecords, visitorSessions } from '@/db/schema';
import type { RetentionRules } from '@/db/types';
import { DAY } from '@/lib/time';
import type { Ctx } from '@/server/core';

/** Rows deleted per statement, so one sweep never holds a huge delete in a single transaction. */
const BATCH = 2_000;
/** At most this many batches per table, workspace and sweep; the next sweep continues. */
const MAX_BATCHES = 50;

export interface BuiltInPurge {
  name: string;
  /** The retention rule it enforces, or null for records with no rule of their own. */
  rule: keyof RetentionRules | null;
  describe: string;
  run: (ctx: Ctx, cutoffs: Record<keyof RetentionRules, Date>) => Promise<number>;
}

async function deleteOlder(ctx: Ctx, table: PgTable & { id: PgColumn; workspaceId: PgColumn }, column: PgColumn, before: Date, extra?: SQL): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const removed = await ctx.db(async (tx) => {
      const where = and(eq(table.workspaceId, ctx.workspaceId), lt(column, before), extra);
      const ids = (await tx.select({ id: table.id }).from(table).where(where).limit(BATCH)).map((r) => r.id as string);
      if (ids.length === 0) return 0;
      await tx.delete(table).where(and(eq(table.workspaceId, ctx.workspaceId), inArray(table.id, ids)));
      return ids.length;
    });
    total += removed;
    if (removed < BATCH) break;
  }
  return total;
}

/**
 * Simulator records (mock checkouts, simulated uploads, the simulated outbox) have no rule of
 * their own: one untouched for longer than the shortest retention period is deleted.
 */
export function simulatorCutoff(rules: RetentionRules, now: Date): Date {
  const days = Math.min(rules.clicksDays, rules.eventsDays, rules.sessionsDays, rules.customerEmailDays, rules.paymentPayloadDays);
  return new Date(now.getTime() - days * DAY);
}

export const BUILT_IN_PURGES: BuiltInPurge[] = [
  {
    name: 'traffic.events',
    rule: 'eventsDays',
    describe: 'Page events (views, scrolls, clicks on the page)',
    run: (ctx, c) => deleteOlder(ctx, events, events.occurredAt, c.eventsDays),
  },
  {
    name: 'traffic.clicks',
    rule: 'clicksDays',
    describe: 'Tracked link clicks',
    run: (ctx, c) => deleteOlder(ctx, clicks, clicks.occurredAt, c.clicksDays),
  },
  {
    name: 'traffic.sessions',
    rule: 'sessionsDays',
    describe: 'Visitor sessions (and the clicks they arrived through)',
    run: (ctx, c) => deleteOlder(ctx, visitorSessions, visitorSessions.lastSeenAt, c.sessionsDays),
  },
  {
    name: 'providers.simulator_records',
    rule: null,
    describe: 'Simulator records (mock checkouts, simulated uploads and emails)',
    run: (ctx) => deleteOlder(ctx, simulatorRecords, simulatorRecords.updatedAt, simulatorCutoff(ctx.workspace.settings.retention, ctx.now())),
  },
];
