/**
 * Durable simulator state in `simulator_records` (never process memory), scoped to the
 * workspace both explicitly and by row-level policy. Writers that read-modify-write lock the
 * row (`FOR UPDATE`) so concurrent control calls cannot lose an update.
 */
import { and, asc, eq } from 'drizzle-orm';
import { schema } from '@/db/client';
import { randomToken } from '@/lib/ids';
import type { Ctx } from '@/server/core';

const { simulatorRecords } = schema;

export type SimData = Record<string, unknown>;

function where(ctx: Ctx, provider: string, kind: string, key: string) {
  return and(
    eq(simulatorRecords.workspaceId, ctx.workspaceId),
    eq(simulatorRecords.provider, provider),
    eq(simulatorRecords.kind, kind),
    eq(simulatorRecords.key, key),
  );
}

export async function readSim(ctx: Ctx, provider: string, kind: string, key: string): Promise<SimData | null> {
  return ctx.db(async (tx) => {
    const [row] = await tx.select().from(simulatorRecords).where(where(ctx, provider, kind, key)).limit(1);
    return row ? row.data : null;
  });
}

/** Insert-or-find on the unique (workspace, provider, kind, key). */
export async function insertSimIfAbsent(
  ctx: Ctx,
  provider: string,
  kind: string,
  key: string,
  data: SimData,
): Promise<{ data: SimData; created: boolean }> {
  return ctx.db(async (tx) => {
    const inserted = await tx
      .insert(simulatorRecords)
      .values({
        id: `sim_${randomToken(16)}`,
        workspaceId: ctx.workspaceId,
        provider,
        kind,
        key,
        data,
        createdAt: ctx.now(),
        updatedAt: ctx.now(),
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) return { data: inserted[0].data, created: true };
    const [row] = await tx.select().from(simulatorRecords).where(where(ctx, provider, kind, key)).limit(1);
    if (!row) throw new Error('Simulator record vanished during insert.');
    return { data: row.data, created: false };
  });
}

/** Lock, transform and store one record. `fn` returns the new data (or null to leave it). */
export async function updateSim<T>(
  ctx: Ctx,
  provider: string,
  kind: string,
  key: string,
  fn: (current: SimData | null) => Promise<{ data: SimData | null; result: T }> | { data: SimData | null; result: T },
): Promise<T> {
  return ctx.db(async (tx) => {
    const [row] = await tx.select().from(simulatorRecords).where(where(ctx, provider, kind, key)).for('update').limit(1);
    const { data, result } = await fn(row ? row.data : null);
    if (data) {
      if (row) {
        await tx.update(simulatorRecords).set({ data, updatedAt: ctx.now() }).where(eq(simulatorRecords.id, row.id));
      } else {
        await tx.insert(simulatorRecords).values({
          id: `sim_${randomToken(16)}`,
          workspaceId: ctx.workspaceId,
          provider,
          kind,
          key,
          data,
          createdAt: ctx.now(),
          updatedAt: ctx.now(),
        });
      }
    }
    return result;
  });
}

export async function listSim(ctx: Ctx, provider: string, kind: string): Promise<{ key: string; data: SimData }[]> {
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(simulatorRecords)
      .where(
        and(eq(simulatorRecords.workspaceId, ctx.workspaceId), eq(simulatorRecords.provider, provider), eq(simulatorRecords.kind, kind)),
      )
      .orderBy(asc(simulatorRecords.createdAt), asc(simulatorRecords.key));
    return rows.map((r) => ({ key: r.key, data: r.data }));
  });
}
