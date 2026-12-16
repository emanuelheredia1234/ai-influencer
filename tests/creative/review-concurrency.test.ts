import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, renders } from '@/db/schema';
import { getBudgetSummary } from '@/server/core';
import { approveScript, draftScript, requestRender, setVideoRendererOverride } from '@/server/creative';
import { useTestDb } from '../helpers/db';
import { setupMondayMap, useSimulatorRenderer } from './helpers';

describe('review: concurrent render requests', () => {
  useTestDb({ postgres: true });
  afterEach(() => setVideoRendererOverride(null));

  it('a double click on Render reserves once and queues one render', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const results = await Promise.allSettled([requestRender(m.ctx, rev.id), requestRender(m.ctx, rev.id), requestRender(m.ctx, rev.id)]);
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const rows = await withSystem((tx) => tx.select().from(renders).where(eq(renders.workspaceId, m.ctx.workspaceId)));
    expect(rows).toHaveLength(1);
    const res = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)));
    expect(res).toHaveLength(1);
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(250);
  });
});
