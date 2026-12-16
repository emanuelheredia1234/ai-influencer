import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs } from '@/db/schema';
import { activeHolds, getValidApproval } from '@/server/core';
import { approveScript, draftScript, getCampaign, getScriptRevision, listScriptRevisions, regenerateDraft, requestRender } from '@/server/creative';
import { listPendingRegeneration, openConflicts, resolveConflict, setCheckoutPrice } from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap } from './helpers';

describe('creative: release 01 exit — a corrected price regenerates the affected draft and no render starts', () => {
  useTestDb({ postgres: true });

  it('holds the drafts that state the price, regenerates them against the corrected offer, and spends nothing', async () => {
    const m = await setupMondayMap();
    const worked = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const tour = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);

    // Checkout says $15, the file says $12: price copy is suppressed, priced drafts are held.
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    for (const id of [worked.id, tour.id]) {
      expect((await activeHolds(m.ctx, 'script_revision', id)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    }
    await expect(requestRender(m.ctx, worked.id)).rejects.toMatchObject({ code: 'not_approved' });

    // The owner confirms $15. Evidence creates offer version 2 and tells creative.
    const [conflict] = await openConflicts(m.ctx, m.product.id);
    const resolution = await resolveConflict(m.ctx, conflict!.id, { chosenValue: '1500 USD', note: 'The checkout is right.' });
    expect(resolution.offer.priceMinor).toBe(1500);
    expect((await listPendingRegeneration(m.ctx)).map((h) => h.subjectId).sort()).toEqual([worked.id, tour.id].sort());

    await drainAll(m.ctx, m.clock);

    for (const creativeId of [m.worked.id, m.tour.id]) {
      const [latest, old] = await listScriptRevisions(m.ctx, creativeId);
      expect(latest).toMatchObject({ revisionNo: 2, status: 'draft', origin: 'regenerated', offerVersionId: resolution.offer.id });
      expect(latest!.changeNote).toContain('Regenerated against offer version 2');
      expect(latest!.storyboard.at(-1)!.line).toContain('$15');
      expect(latest!.scriptText).not.toContain('$12');
      expect(old).toMatchObject({ revisionNo: 1, status: 'superseded' });
      expect(await activeHolds(m.ctx, 'script_revision', old!.id)).toEqual([]);
      expect(await getValidApproval(m.ctx, 'script_revision', old!.id, old!.contentHash)).toBeNull();
      // The regenerated draft waits for the owner; it is not approved by itself.
      expect(await getValidApproval(m.ctx, 'script_revision', latest!.id, latest!.contentHash)).toBeNull();
    }
    expect(await listPendingRegeneration(m.ctx)).toEqual([]);
    expect((await getCampaign(m.ctx, m.campaign.id))!.offerVersionId).toBe(resolution.offer.id);

    // No paid render started.
    const renderJobs = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'render.run'))));
    expect(renderJobs).toEqual([]);
    const reservations = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)));
    expect(reservations).toEqual([]);
    expect((await getScriptRevision(m.ctx, worked.id))!.status).toBe('superseded');
  });

  it('regenerating by hand is idempotent in effect: the newest draft replaces the previous one', async () => {
    const m = await setupMondayMap();
    const first = await draftScript(m.ctx, m.worked.id);
    const again = await regenerateDraft(m.ctx, m.worked.id, { reason: 'Owner asked for a fresh draft.' });
    expect(again).toMatchObject({ revisionNo: 2, origin: 'regenerated', status: 'draft' });
    expect((await getScriptRevision(m.ctx, first.id))!.status).toBe('superseded');
  });
});
