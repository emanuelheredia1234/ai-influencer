import { afterEach, describe, expect, it } from 'vitest';
import { activeHolds, getAsset, listActivity, readPublicAsset } from '@/server/core';
import {
  approveRender,
  approveScript,
  draftScript,
  getQualityReview,
  getRender,
  HUMAN_ITEMS,
  latestApprovedRender,
  requestRender,
  runQualityCheck,
  setChecklistItem,
  setVideoRendererOverride,
} from '@/server/creative';
import { setCheckoutPrice } from '@/server/evidence';
import { createLink } from '@/server/traffic';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap } from './helpers';

describe('review: latestApprovedRender after the script it was made from is held', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('a price correction that holds the script also withdraws the approved render that states the old price', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    await drainAll(m.ctx, m.clock);
    await createLink(m.ctx, {
      campaignId: m.campaign.id,
      creativeId: m.worked.id,
      placementCode: 'P1',
      channel: 'tiktok',
      destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
      destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
    });
    const review = await runQualityCheck(m.ctx, render.id);
    for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, review.id, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
    expect((await getQualityReview(m.ctx, { renderId: render.id }))!.status).toBe('passed');
    await approveRender(m.ctx, render.id);
    expect(await latestApprovedRender(m.ctx, m.worked.id)).not.toBeNull();

    // The checkout says $15; the video says "$12". The script is held for the price mismatch.
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    expect((await activeHolds(m.ctx, 'script_revision', rev.id)).map((h) => h.reasonCode)).toContain('price_mismatch');

    // Withdrawn by the same call that placed the hold: nothing has asked for the latest render yet.
    const withdrawn = (await getRender(m.ctx, render.id))!;
    expect((await getAsset(m.ctx, withdrawn.videoAssetId!))!.publicOk).toBe(false);
    if (withdrawn.thumbnailAssetId) expect((await getAsset(m.ctx, withdrawn.thumbnailAssetId))!.publicOk).toBe(false);
    expect(await readPublicAsset(withdrawn.videoAssetId!)).toBeNull();
    expect((await listActivity(m.ctx, { subject: { type: 'render', id: render.id } })).map((a) => a.action)).toContain('render.withdrawn');

    // Distribution publishes whatever latestApprovedRender returns: it must not return the $12 video now.
    expect(await latestApprovedRender(m.ctx, m.worked.id)).toBeNull();
    const done = (await getRender(m.ctx, render.id))!;
    expect((await getAsset(m.ctx, done.videoAssetId!))!.publicOk).toBe(false);
  });
});
