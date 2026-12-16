import { afterEach, describe, expect, it } from 'vitest';
import { readPublicAsset } from '@/server/core';
import {
  addClaim,
  approveOfferVersion,
  comparePrices,
  decideClaim,
  getCurrentOfferVersion,
  grantRights,
  importUrlSource,
  listSampleAssets,
  listSources,
  listUsableClaims,
  openConflicts,
  recheckBeforeRelease,
  refreshSource,
  resolveConflict,
  setCheckoutPrice,
} from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { checkoutHtml, importPlanner, resetPages, servePages, setupEvidence } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const CHECKOUT = 'https://shop.example.com/monday-map';

async function approvedPlanner() {
  const s = await setupEvidence();
  const { product, imported } = await importPlanner(s.ctx, s.drain);
  const offer = (await getCurrentOfferVersion(s.ctx, product.id))!;
  await approveOfferVersion(s.ctx, offer.id);
  return { ...s, product, offer, fileVersionId: imported.version.id };
}

describe('review: evidence domain defects', () => {
  useTestDb({ postgres: true });
  afterEach(() => resetPages());

  it('an approved "$12" price claim is not usable while the price is in conflict, nor after the owner corrects it to $15', async () => {
    const { ctx, product, offer } = await approvedPlanner();
    const ev = offer.fieldEvidence.price!;
    const claim = await addClaim(ctx, product.id, {
      statement: 'Only $12, one time.',
      kind: 'price',
      evidence: [{ sourceVersionId: ev.sourceVersionId, locator: ev.locator, excerpt: ev.excerpt }],
    });
    await decideClaim(ctx, claim.id, { action: 'approve' });
    expect((await listUsableClaims(ctx, product.id)).map((c) => c.id)).toContain(claim.id);

    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    // E3: price copy is suppressed until the seller resolves it.
    expect((await listUsableClaims(ctx, product.id)).map((c) => c.id)).not.toContain(claim.id);

    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1500 USD' });
    // The price is now $15; a claim stating $12 must not be usable copy.
    expect((await listUsableClaims(ctx, product.id)).map((c) => c.id)).not.toContain(claim.id);
  });

  it('owner re-enters a checkout price seen before: the comparison uses the old current version and says "match"', async () => {
    const { ctx, product } = await approvedPlanner();
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD', note: 'Seller will fix checkout.' });
    const fixed = await setCheckoutPrice(ctx, product.id, { priceMinor: 1200, currency: 'USD' });
    expect(fixed.comparison.status).toBe('match');
    // The checkout goes back to $15.
    const reverted = await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    expect(reverted.comparison.status).toBe('mismatch');
  });

  it('a checkout page that reverts to an earlier price is reported unchanged and release passes with the wrong price', async () => {
    const { ctx, product } = await approvedPlanner();
    servePages({ [CHECKOUT]: checkoutHtml('$15.00') });
    await importUrlSource(ctx, product.id, CHECKOUT, { role: 'checkout' });
    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    const v2offer = (await getCurrentOfferVersion(ctx, product.id))!;
    await approveOfferVersion(ctx, v2offer.id);

    servePages({ [CHECKOUT]: checkoutHtml('$12.00') });
    const [src] = (await listSources(ctx, product.id)).filter((s) => s.role === 'checkout');
    expect((await refreshSource(ctx, src!.id)).status).not.toBe('failed');

    // Seller puts the price back to $15: identical bytes to version 1.
    servePages({ [CHECKOUT]: checkoutHtml('$15.00') });
    const check = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(check.ok).toBe(false);
    expect(check.changes.map((c) => c.kind)).toContain('price_mismatch');
  });

  it('release recheck passes while the checkout page still shows $15 after the owner kept the $12 file price', async () => {
    const { ctx, product } = await approvedPlanner();
    servePages({ [CHECKOUT]: checkoutHtml('$15.00') });
    await importUrlSource(ctx, product.id, CHECKOUT, { role: 'checkout' });
    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    await approveOfferVersion(ctx, (await getCurrentOfferVersion(ctx, product.id))!.id);
    // Nothing changed at checkout: it still charges $15, the offer says $12.
    const check = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(check.ok).toBe(false);
  });

  it('an expired sample-page grant leaves its rendered pages publicly readable', async () => {
    const { ctx, product, clock } = await approvedPlanner();
    const { samples } = await grantRights(ctx, {
      kind: 'sample_pages',
      productId: product.id,
      pages: [2],
      grantor: 'Owner',
      source: 'Owner confirmation',
      allowedUse: 'Public previews',
      expiresAt: new Date(clock.now().getTime() + DAY),
    });
    expect(samples).toHaveLength(1);
    clock.advance(3 * DAY);
    expect(await listSampleAssets(ctx, product.id)).toEqual([]);
    // The grant has expired: the page must no longer be public (E6, I2).
    expect(await readPublicAsset(samples[0]!.id)).toBeNull();
  });

  it('concurrent price comparisons open only one conflict', async () => {
    const { ctx, product } = await approvedPlanner();
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const [conflict] = await openConflicts(ctx, product.id);
    // Owner keeps $12; the checkout record still says $15, so the next comparison reopens.
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    await Promise.all([comparePrices(ctx, product.id), comparePrices(ctx, product.id), comparePrices(ctx, product.id)]);
    expect(await openConflicts(ctx, product.id)).toHaveLength(1);
  });
});
