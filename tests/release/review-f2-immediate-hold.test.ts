/**
 * Review: F2 says "Hold affected posts". An approved (or scheduled) post whose script now
 * carries a price mismatch must show as held as soon as the price changes, not only when the
 * release step happens to recheck it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { approvePublication, createPublication, getPublication, runAccessTest } from '@/server/distribution';
import { setCheckoutPrice } from '@/server/evidence';
import { setVideoRendererOverride } from '@/server/creative';
import { useTestDb as attachTestDb } from '../helpers/db';
import { advance, resetProvider, setupDistribution } from '../distribution/helpers';

attachTestDb({ postgres: true });
afterEach(() => {
  resetProvider();
  setVideoRendererOverride(null);
});

describe('F2 hold is immediate', () => {
  it('the approved post is on hold right after the checkout price changes', async () => {
    const s = await setupDistribution({ name: 'F2 review' });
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
    await setCheckoutPrice(s.ctx, s.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'checkout preview' });
    await advance(s, 1_000);
    const detail = (await getPublication(s.ctx, publication.id))!;
    expect({ status: detail.publication.status, holds: detail.holds.length > 0 }).toEqual({ status: 'on_hold', holds: true });
  });
});
