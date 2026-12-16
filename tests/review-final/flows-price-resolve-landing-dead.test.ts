/**
 * Review finding (cross-domain, E3/E4/F2 → traffic → commerce): after a price conflict is
 * resolved, the published landing page can never sell again under its slug.
 *
 * Flow: Monday Map offer v1 ($12) approved, landing page /p/<slug> published with checkout, a
 * tracked link and posts point at it. The checkout preview shows $15 → conflict, the page is
 * held (correct). The owner confirms $12 ("the checkout preview was wrong") and approves the
 * offer version that resolution created (v2). Now:
 *
 * - The page stays bound to the superseded v1: the public page says "Price being confirmed"
 *   and checkout is refused ("This offer has not been approved for sale.") indefinitely.
 * - A new version of the same page cannot be published either ("The offer of this page was
 *   replaced by a newer version. Create a page for the current offer.") — a new page means a
 *   new slug, so every tracked link and every already-published post keeps sending buyers to
 *   a page that cannot sell.
 * - Nothing in the owner's queue says so: sales stop silently.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { listAttention } from '@/server/core';
import { startCheckout } from '@/server/commerce';
import { setVideoRendererOverride } from '@/server/creative';
import { approveOfferVersion, openConflicts, resolveConflict, setCheckoutPrice } from '@/server/evidence';
import { addLandingPageVersion, createLandingPage, loadPublicLanding, publishLandingPageVersion, type LandingPageVersion } from '@/server/traffic';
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
};

describe('flows/price: a confirmed price lets the published page sell again', () => {
  attachTestDb();
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('after the conflict is resolved and the offer re-approved, /p/<slug> can take orders again', async () => {
    const s = await setupDistribution({ name: 'Resolve studio' });
    const created = await createLandingPage(s.ctx, { productId: s.product.id, offerVersionId: s.offer.id, slug: 'monday-map', content: content as never });
    await publishLandingPageVersion(s.ctx, created.version.id);
    await startCheckout(asPublic(s.ctx), { landingPageVersionId: created.version.id }); // sells at $12

    await setCheckoutPrice(s.ctx, s.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Checkout preview.' });
    const [conflict] = await openConflicts(s.ctx, s.product.id);
    const resolution = await resolveConflict(s.ctx, conflict!.id, { chosenValue: '1200 USD', note: 'The checkout preview was wrong.' });
    await approveOfferVersion(s.ctx, resolution.offer.id);
    await advance(s, 60_000);

    // The owner either can put the same page back on sale (a fresh version for the current
    // offer, approved again), or is at least told that the page cannot sell.
    let republished: LandingPageVersion | null = null;
    let refusal: string | null = null;
    try {
      const v2 = await addLandingPageVersion(s.ctx, created.page.id, { content: content as never });
      await publishLandingPageVersion(s.ctx, v2.id);
      republished = v2;
    } catch (error) {
      refusal = (error as Error).message;
    }
    const pageItems = (await listAttention(s.ctx, { status: 'open' })).filter((a) => a.actionHref?.startsWith('/app/pages'));

    const publicPage = await loadPublicLanding('monday-map', { visitorId: null, consent: 'unset' });
    let checkout: string;
    try {
      await startCheckout(asPublic(s.ctx), { landingPageVersionId: publicPage!.version!.id });
      checkout = 'ok';
    } catch (error) {
      checkout = (error as Error).message;
    }
    const state = { republished: Boolean(republished), refusal, checkout, checkoutShown: publicPage?.checkoutEnabled, pageItems: pageItems.length };
    expect(state.checkout === 'ok' || state.pageItems > 0, JSON.stringify(state)).toBe(true);
    expect(state.republished, JSON.stringify(state)).toBe(true);
  });
});
