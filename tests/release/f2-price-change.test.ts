/**
 * Release test F2: the checkout changes price after approval.
 * Expected: affected posts are held, the old and new values are shown, and a fresh approval is
 * required. Also the release 01 exit test: the corrected price regenerates the affected draft
 * and no paid render starts.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs } from '@/db/schema';
import { activeHolds, getValidApproval, listAttention } from '@/server/core';
import { approveScript, draftScript, listScriptRevisions, requestRender, setVideoRendererOverride } from '@/server/creative';
import { approvePublication, createPublication, getPublication, releasePublication, runAccessTest } from '@/server/distribution';
import { getOfferVersion, listPendingRegeneration, openConflicts, resolveConflict, setCheckoutPrice } from '@/server/evidence';
import { useTestDb as attachTestDb } from '../helpers/db';
import { drainAll, setupMondayMap } from '../creative/helpers';
import { advance, resetProvider, setupDistribution } from '../distribution/helpers';

attachTestDb({ postgres: true });

afterEach(() => {
  resetProvider();
  setVideoRendererOverride(null);
});

describe('release: F2 price change after approval', () => {
  it('holds the approved post, shows $12 → $15, and needs a fresh approval', async () => {
    const s = await setupDistribution({ name: 'F2 studio' });
    const youtube = s.account('youtube');
    await runAccessTest(s.ctx, youtube.id, { renderId: s.render.id });
    await advance(s, 120_000);
    const { publication } = await createPublication(s.ctx, {
      creativeId: s.worked.id,
      connectedAccountId: youtube.id,
      channel: 'youtube',
      placementCode: 'P1',
      mode: 'direct',
      title: 'Plan Thursday dinner first',
      postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
      destinationUrl: s.destination,
    });
    await approvePublication(s.ctx, publication.id);
    expect(await getValidApproval(s.ctx, 'publication', publication.id, publication.contentHash)).not.toBeNull();

    // The checkout now says $15; the approved offer (from the file) says $12.
    const change = await setCheckoutPrice(s.ctx, s.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    expect(change.comparison.status).toBe('mismatch');
    expect((await getOfferVersion(s.ctx, s.offer.id))!.priceCopySuppressed).toBe(true);

    // The old and new values, with where each came from.
    const [conflict] = await openConflicts(s.ctx, s.product.id);
    expect(conflict!.values.map((v) => v.value)).toEqual(['1200 USD', '1500 USD']);
    const item = (await listAttention(s.ctx)).find((a) => a.code === 'price_mismatch');
    expect(item).toMatchObject({ kind: 'held', title: 'Price mismatch' });
    expect(item!.body).toContain('$12');
    expect(item!.body).toContain('$15');

    // The draft behind the post is held; the post cannot go out.
    const holds = await activeHolds(s.ctx, 'script_revision', s.rev.id);
    expect(holds.map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    expect(holds[0]!.detail).toMatchObject({ oldValue: '1200 USD', newValue: '1500 USD' });
    // F2 "Hold affected posts": the approved post shows as held as soon as the price changes,
    // before anyone tries to release it.
    await advance(s, 1_000);
    const held = (await getPublication(s.ctx, publication.id))!;
    expect({ status: held.publication.status, holds: held.holds.length > 0 }).toEqual({ status: 'on_hold', holds: true });

    // Released anyway, the release step rechecks the offer and keeps the post held instead of sending it.
    await releasePublication(s.ctx, publication.id).catch(() => undefined);
    await advance(s, 2 * 60_000);
    const detail = (await getPublication(s.ctx, publication.id))!;
    expect(detail.publication.status).toBe('on_hold');
    expect(detail.holds.length).toBeGreaterThan(0);
    expect(s.log.uploads.filter((u) => u.externalId === publication.id)).toHaveLength(0);

    // The owner confirms $15: the approvals that covered the old price expire, so the post
    // needs a fresh approval of its new version before it can go out.
    await resolveConflict(s.ctx, conflict!.id, { chosenValue: '1500 USD', note: 'The checkout is right.' });
    expect(await getValidApproval(s.ctx, 'script_revision', s.rev.id, s.rev.contentHash)).toBeNull();
    await expect(approvePublication(s.ctx, publication.id)).rejects.toBeTruthy();
    expect(s.log.uploads.filter((u) => u.externalId === publication.id)).toHaveLength(0);
  });

  it('release 01 exit: the corrected price regenerates the affected draft; no paid render starts', async () => {
    const m = await setupMondayMap({ name: 'Release 01 studio' });
    const worked = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD' });
    await expect(requestRender(m.ctx, worked.id)).rejects.toMatchObject({ code: 'not_approved' });

    const [conflict] = await openConflicts(m.ctx, m.product.id);
    const resolution = await resolveConflict(m.ctx, conflict!.id, { chosenValue: '1500 USD' });
    expect((await listPendingRegeneration(m.ctx)).map((h) => h.subjectId)).toContain(worked.id);
    await drainAll(m.ctx, m.clock);

    const [latest, old] = await listScriptRevisions(m.ctx, m.worked.id);
    expect(latest).toMatchObject({ revisionNo: 2, status: 'draft', origin: 'regenerated', offerVersionId: resolution.offer.id });
    expect(latest!.scriptText).toContain('$15');
    expect(latest!.scriptText).not.toContain('$12');
    expect(old!.status).toBe('superseded');
    // The regenerated draft waits for the owner, and nothing was spent.
    expect(await getValidApproval(m.ctx, 'script_revision', latest!.id, latest!.contentHash)).toBeNull();
    const renderJobs = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'render.run'))));
    expect(renderJobs).toEqual([]);
    expect(await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)))).toEqual([]);
  });
});
