import { afterEach, describe, expect, it } from 'vitest';
import { activeHolds, readPublicAsset, setDependencies } from '@/server/core';
import {
  addClaim,
  approveOfferVersion,
  decideClaim,
  expireRightsGrants,
  getCurrentOfferVersion,
  getProductRecord,
  grantRights,
  importFileSource,
  importUrlSource,
  listClaims,
  listRights,
  listSources,
  listUsableClaims,
  openConflicts,
  recheckBeforeRelease,
  refreshSource,
  resolveConflict,
  setCheckoutPrice,
} from '@/server/evidence';
import { buildSamplePlannerPdf } from '@/server/media';
import { buildPreviewHref } from '@/app/(studio)/app/products/_lib';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestScriptRevision } from '../helpers/records';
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

describe('evidence review fixes', () => {
  useTestDb({ postgres: true });
  afterEach(() => resetPages());

  it('EV-1: re-uploading the file of an earlier version makes it current again (A → B → A); the current one stays a no-op', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported } = await importPlanner(ctx, drain);
    const a = await buildSamplePlannerPdf();
    const b = await buildSamplePlannerPdf({ edition: 3 });
    const second = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes: b });
    expect(second.created).toBe(true);
    await drain();
    const again = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes: a });
    expect(again.created).toBe(true);
    expect(again.version.id).not.toBe(imported.version.id);
    expect(again.version.contentHash).toBe(imported.version.contentHash);
    await drain();
    const [source] = (await listSources(ctx, product.id)).filter((s) => s.role === 'file');
    expect(source!.currentVersionId).toBe(again.version.id);
    // The current content again: nothing changes.
    const noop = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes: a });
    expect(noop.created).toBe(false);
    expect(noop.version.id).toBe(again.version.id);
  });

  it('EV-1: a checkout page back at an earlier price becomes the current version and reopens the mismatch', async () => {
    const { ctx, product } = await approvedPlanner();
    servePages({ [CHECKOUT]: checkoutHtml('$15.00') });
    const first = await importUrlSource(ctx, product.id, CHECKOUT, { role: 'checkout' });
    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    servePages({ [CHECKOUT]: checkoutHtml('$12.00') });
    await refreshSource(ctx, first.source.id);
    expect(await openConflicts(ctx, product.id)).toHaveLength(0);
    servePages({ [CHECKOUT]: checkoutHtml('$15.00') });
    const outcome = await refreshSource(ctx, first.source.id);
    expect(outcome.versionId).not.toBe(first.version.id);
    const [src] = (await listSources(ctx, product.id)).filter((s) => s.role === 'checkout');
    expect(src!.currentVersionId).toBe(outcome.versionId);
    expect(await openConflicts(ctx, product.id)).toHaveLength(1);
  });

  it('EV-2: an owner-entered checkout price that still differs from the kept offer blocks release; a matching one passes', async () => {
    const { ctx, product } = await approvedPlanner();
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    await approveOfferVersion(ctx, (await getCurrentOfferVersion(ctx, product.id))!.id);
    const blocked = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(blocked.ok).toBe(false);
    expect(blocked.changes.map((c) => c.kind)).toContain('price_mismatch');

    const [reopened] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, reopened!.id, { chosenValue: '1200 USD' });
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1200, currency: 'USD' });
    await approveOfferVersion(ctx, (await getCurrentOfferVersion(ctx, product.id))!.id);
    const clean = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(clean.changes.map((c) => c.kind)).not.toContain('price_mismatch');
  });

  it('EV-3: drafts using a price claim are held during the conflict; a claim naming the chosen price is usable again, one naming the old price stays held', async () => {
    const { ctx, product, offer } = await approvedPlanner();
    const ev = offer.fieldEvidence.price!;
    const cite = [{ sourceVersionId: ev.sourceVersionId, locator: ev.locator, excerpt: ev.excerpt }];
    const old = await addClaim(ctx, product.id, { statement: 'Only $12, one time.', kind: 'price', evidence: cite });
    const plain = await addClaim(ctx, product.id, { statement: 'One payment, no subscription.', kind: 'price', evidence: cite });
    await decideClaim(ctx, old.id, { action: 'approve' });
    await decideClaim(ctx, plain.id, { action: 'approve' });

    const campaign = await createTestCampaign(ctx, product.id);
    const draftOld = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'approved');
    const draftPlain = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'approved');
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: draftOld }, [{ type: 'claim', id: old.id }]);
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: draftPlain }, [{ type: 'claim', id: plain.id }]);

    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    expect(await listUsableClaims(ctx, product.id)).toEqual([]);
    expect((await activeHolds(ctx, 'script_revision', draftOld)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    expect((await activeHolds(ctx, 'script_revision', draftPlain)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);

    // A price claim added while the price is in conflict is not usable either.
    const during = await addClaim(ctx, product.id, { statement: 'Just $12.', kind: 'price', evidence: cite });
    expect(during.evidenceStatus).toBe('conflict');

    const [conflict] = await openConflicts(ctx, product.id);
    await resolveConflict(ctx, conflict!.id, { chosenValue: '1500 USD' });
    const byId = new Map((await listClaims(ctx, product.id)).map((c) => [c.id, c]));
    expect(byId.get(old.id)!.evidenceStatus).toBe('stale');
    expect(byId.get(plain.id)!.usable).toBe(true);
    expect((await activeHolds(ctx, 'script_revision', draftOld)).map((h) => h.reasonCode)).toEqual(['price_changed']);
    expect(await activeHolds(ctx, 'script_revision', draftPlain)).toEqual([]);
  });

  it('EV-5: an expired sample-page grant is withdrawn like a revocation: pages private, dependents held, owner told', async () => {
    const { ctx, product, clock } = await approvedPlanner();
    const { grant, samples } = await grantRights(ctx, {
      kind: 'sample_pages',
      productId: product.id,
      pages: [2],
      grantor: 'Owner',
      source: 'Owner confirmation',
      allowedUse: 'Public previews',
      expiresAt: new Date(clock.now().getTime() + DAY),
    });
    const campaign = await createTestCampaign(ctx, product.id);
    await setDependencies(ctx, { dependentType: 'campaign', dependentId: campaign }, [{ type: 'rights_grant', id: grant.id }]);
    expect(await expireRightsGrants(ctx)).toEqual({ expired: [], heldCount: 0 });

    clock.advance(2 * DAY);
    const swept = await expireRightsGrants(ctx);
    expect(swept.expired).toEqual([grant.id]);
    expect(await readPublicAsset(samples[0]!.id)).toBeNull();
    expect((await activeHolds(ctx, 'campaign', campaign)).map((h) => h.reasonCode)).toEqual(['rights_expired']);
    expect((await listRights(ctx, { productId: product.id })).map((r) => r.status)).toEqual(['expired']);
    expect(await expireRightsGrants(ctx)).toEqual({ expired: [], heldCount: 0 });
  });

  it('EV-5: a viewer reading the product record triggers the sweep; an expired testimonial is not verified', async () => {
    const { ctx, product, clock } = await approvedPlanner();
    await grantRights(ctx, {
      kind: 'testimonial',
      productId: product.id,
      grantor: 'Customer',
      source: 'Signed release',
      allowedUse: 'Quote in ads',
      expiresAt: new Date(clock.now().getTime() + DAY),
    });
    expect((await getProductRecord(ctx, product.id)).verifiedTestimonials).toHaveLength(1);
    clock.advance(2 * DAY);
    const record = await getProductRecord(asRole(ctx, 'viewer'), product.id);
    expect(record.verifiedTestimonials).toEqual([]);
    expect(record.rights.map((r) => r.status)).toEqual(['expired']);
  });

  it('EV-6: "Build campaign preview" goes to the campaign setup with the product preselected', () => {
    expect(buildPreviewHref('prd_1')).toBe('/app/campaigns/new?productId=prd_1');
  });
});
