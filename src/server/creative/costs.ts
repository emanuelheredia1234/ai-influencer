/**
 * Production cost per creative (REQUIREMENTS G4, H1, M3): the settled actual cost of every
 * render attempt, failed attempts included (R2). Measurement compares presenters and approaches
 * on these numbers. A creative with no settled render has a null cost, never 0.
 */
import { and, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { campaigns, creatives, renders } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import { isPeriod, nextPeriod } from '@/lib/time';
import { requireRole, type Ctx } from '@/server/core';

export interface CreativeCost {
  creativeId: string;
  creativeCode: string;
  campaignId: string;
  campaignCode: string;
  angle: string;
  presenterVersionId: string | null;
  currency: string;
  /** Settled actual cost of every attempt in the period, failed ones included. */
  costMinor: number;
  attempts: number;
  failedAttempts: number;
  /** `observed` when a provider bill was settled; `modeled` while the cost is the assumed cost per clip. */
  label: EvidenceLabel;
}

/** Start of a `YYYY-MM` period in the workspace time zone, as an instant. */
function periodStart(period: string, timeZone: string): Date {
  const [y, m] = period.split('-').map(Number) as [number, number];
  // Find the UTC instant whose wall time in the zone is the 1st at 00:00.
  const guess = Date.UTC(y, m - 1, 1);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asWall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess - (asWall - guess));
}

/**
 * Settled production cost per creative, optionally for one reporting period (`YYYY-MM`, by
 * render completion time in the workspace time zone) and one campaign.
 */
export async function costsByCreative(ctx: Ctx, filters: { period?: string; campaignId?: string } = {}): Promise<CreativeCost[]> {
  requireRole(ctx, 'viewer');
  if (filters.period && !isPeriod(filters.period)) throw new ValidationError('Use a period like 2026-12.');
  const tz = ctx.workspace.settings.timezone;
  const range = filters.period ? [periodStart(filters.period, tz), periodStart(nextPeriod(filters.period), tz)] : null;
  const rows = await ctx.db((tx) =>
    tx
      .select({
        creativeId: creatives.id,
        creativeCode: creatives.code,
        campaignId: campaigns.id,
        campaignCode: campaigns.code,
        angle: creatives.angle,
        presenterVersionId: sql<string | null>`coalesce(${creatives.presenterVersionId}, ${campaigns.presenterVersionId})`,
        currency: campaigns.currency,
        costMinor: sql<number>`sum(${renders.actualCostMinor})::int`,
        attempts: sql<number>`count(*)::int`,
        failedAttempts: sql<number>`count(*) filter (where ${renders.status} = 'failed')::int`,
        billed: sql<number>`count(*) filter (where ${renders.settings}->>'costBasis' = 'billed')::int`,
      })
      .from(renders)
      .innerJoin(creatives, eq(creatives.id, renders.creativeId))
      .innerJoin(campaigns, eq(campaigns.id, creatives.campaignId))
      .where(
        and(
          eq(renders.workspaceId, ctx.workspaceId),
          isNotNull(renders.actualCostMinor),
          sql`${renders.actualCostMinor} > 0`,
          ...(filters.campaignId ? [eq(campaigns.id, filters.campaignId)] : []),
          ...(range ? [gte(renders.completedAt, range[0]!), lt(renders.completedAt, range[1]!)] : []),
        ),
      )
      .groupBy(creatives.id, creatives.code, campaigns.id, campaigns.code, creatives.angle, creatives.presenterVersionId, campaigns.presenterVersionId, campaigns.currency)
      .orderBy(campaigns.code, creatives.code),
  );
  return rows.map((r) => ({
    creativeId: r.creativeId,
    creativeCode: r.creativeCode,
    campaignId: r.campaignId,
    campaignCode: r.campaignCode,
    angle: r.angle,
    presenterVersionId: r.presenterVersionId,
    currency: r.currency,
    costMinor: Number(r.costMinor),
    attempts: Number(r.attempts),
    failedAttempts: Number(r.failedAttempts),
    label: Number(r.billed) === Number(r.attempts) ? 'observed' : 'modeled',
  }));
}
