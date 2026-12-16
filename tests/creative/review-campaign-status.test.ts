import { afterEach, describe, expect, it } from 'vitest';
import { getBudgetSummary } from '@/server/core';
import { approveScript, draftScript, requestRender, setCampaignStatus, setVideoRendererOverride } from '@/server/creative';
import { useTestDb } from '../helpers/db';
import { setupMondayMap, useSimulatorRenderer } from './helpers';

describe('review: renders of a closed or paused campaign', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  for (const status of ['paused', 'archived'] as const) {
    it(`does not reserve money for a render of a ${status} campaign`, async () => {
      const m = await setupMondayMap();
      await useSimulatorRenderer();
      const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
      await setCampaignStatus(m.ctx, m.campaign.id, status);
      await requestRender(m.ctx, rev.id).catch(() => null);
      expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(0);
    });
  }
});
