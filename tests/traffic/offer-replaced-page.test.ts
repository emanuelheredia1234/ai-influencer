/**
 * A published page whose offer version is replaced (F2): the owner's queue says the page cannot
 * sell, a new version of the same page moves it to the current offer (same slug), and publishing
 * that version closes the item. Rollback never restores a version of the replaced offer.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { listAttention } from '@/server/core';
import { startCheckout } from '@/server/commerce';
import { setVideoRendererOverride } from '@/server/creative';
import { approveOfferVersion, openConflicts, resolveConflict, setCheckoutPrice } from '@/server/evidence';
import { addLandingPageVersion, createLandingPage, getLandingPage, publishLandingPageVersion, rollbackLandingPage } from '@/server/traffic';
import { registerTrafficJobs } from '@/server/traffic/jobs';
import { asPublic } from '../helpers/factories';
import { useTestDb as attachTestDb } from '../helpers/db';
import { advance, resetProvider, setupDistribution } from '../distribution/helpers';

const content = {
  headline: 'Plan the whole week on one page',
  order: ['headline', 'sample', 'contents', 'cta', 'faq'],
  bullets: [{ text: 'A six-page printable planner.' }],
  sampleAssetIds: [],
  ctaLabel: 'Get it now',
  showPrice: true,
  faq: [],
} as never;

describe('traffic: a page on a replaced offer', () => {
  attachTestDb();
  beforeAll(() => registerTrafficJobs());
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('is flagged, moves to the current offer with a new version, and cannot roll back to the old offer', async () => {
    const s = await setupDistribution({ name: 'Replaced offer studio' });
    const created = await createLandingPage(s.ctx, { productId: s.product.id, offerVersionId: s.offer.id, slug: 'week-plan', content });
    await publishLandingPageVersion(s.ctx, created.version.id);

    await setCheckoutPrice(s.ctx, s.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Checkout preview.' });
    const [conflict] = await openConflicts(s.ctx, s.product.id);
    const resolution = await resolveConflict(s.ctx, conflict!.id, { chosenValue: '1200 USD', note: 'The checkout preview was wrong.' });
    await advance(s, 1_000);

    const flagged = (await listAttention(s.ctx, { status: 'open' })).filter((a) => a.code === 'landing_offer_replaced');
    expect(flagged.map((a) => a.actionHref)).toEqual([`/app/pages/${created.page.id}`]);

    await approveOfferVersion(s.ctx, resolution.offer.id);
    const v2 = await addLandingPageVersion(s.ctx, created.page.id, { content });
    expect(v2.offerVersionId).toBe(resolution.offer.id);
    await publishLandingPageVersion(s.ctx, v2.id);

    const detail = (await getLandingPage(s.ctx, created.page.id))!;
    expect({ slug: detail.page.slug, offer: detail.page.offerVersionId }).toEqual({ slug: 'week-plan', offer: resolution.offer.id });
    expect((await listAttention(s.ctx, { status: 'open' })).filter((a) => a.code === 'landing_offer_replaced')).toEqual([]);
    const sold = await startCheckout(asPublic(s.ctx), { landingPageVersionId: v2.id });
    expect(sold.orderNumber).toBeTruthy();

    await expect(rollbackLandingPage(s.ctx, created.page.id)).rejects.toThrow(/replaced/);
  });
});
