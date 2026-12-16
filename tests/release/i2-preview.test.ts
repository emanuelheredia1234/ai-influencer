/**
 * Release test I2 (first development instruction): a test workspace with the sample six-page
 * PDF and a mock checkout; the offer is extracted with page references; a price mismatch is
 * shown and corrected; a presenter and a storyboard are generated; the approved script is
 * exported; every revision is kept. Plus the three required refusals: missing rights, a
 * rejected claim and an invalid destination.
 */
import { describe, expect, it } from 'vitest';
import {
  approvePresenterVersion,
  approveScript,
  createCampaign,
  createPresenter,
  draftScript,
  editScript,
  getCampaign,
  latestApprovedRevision,
  listScriptRevisions,
  scriptTextOf,
} from '@/server/creative';
import {
  approveOfferVersion,
  decideClaim,
  getCurrentOfferVersion,
  grantRights,
  listClaims,
  listOfferVersions,
  listSampleAssets,
  openConflicts,
  renderSamplePage,
  resolveConflict,
  setCheckoutPrice,
} from '@/server/evidence';
import { getPaymentProvider } from '@/server/providers/payments';
import { createLink } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { importPlanner, setupEvidence } from '../evidence/helpers';
import { setupMondayMap } from '../creative/helpers';
import { registerCreativeJobs } from '@/server/creative/jobs';
import { registerCreativeSimulators } from '@/server/creative/simulators';

attachTestDb({ postgres: true });

const OWNER_GRANT = { grantor: 'Owner', source: 'Owner confirmation in setup', allowedUse: 'Public sample in promotion' };

describe('release: I2 offer preview from the sample PDF', () => {
  it('extracts with page references, shows and corrects a price mismatch, drafts presenter and storyboard, keeps every revision', async () => {
    registerCreativeJobs();
    registerCreativeSimulators();
    const { ctx, drain } = await setupEvidence({ name: 'I2 studio' });
    // A mock checkout: no payment keys, the simulated provider.
    expect((await getPaymentProvider(ctx)).id).toBe('mock');
    const { product } = await importPlanner(ctx, drain);

    // The offer, with the page each fact came from.
    const offer = (await getCurrentOfferVersion(ctx, product.id))!;
    expect(offer).toMatchObject({ title: 'Monday Map', priceMinor: 1200, currency: 'USD' });
    expect(offer.fieldEvidence.price?.locator.page).toBe(1);
    expect(Object.values(offer.fieldEvidence).every((e) => typeof e.locator.page === 'number')).toBe(true);

    // Price mismatch shown, then corrected by the owner (the file is right).
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Checkout preview' });
    const [conflict] = await openConflicts(ctx, product.id);
    expect(conflict!.values.map((v) => v.value)).toEqual(['1200 USD', '1500 USD']);
    const corrected = await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD', note: 'The checkout preview was wrong.' });
    expect(await openConflicts(ctx, product.id)).toEqual([]);
    await approveOfferVersion(ctx, corrected.offer.id);
    // Every revision of the offer is kept.
    expect((await listOfferVersions(ctx, product.id)).length).toBeGreaterThanOrEqual(2);

    // Claims, sample rights, presenter and storyboard.
    for (const claim of await listClaims(ctx, product.id)) {
      if (claim.disposition === 'remove') await decideClaim(ctx, claim.id, { action: 'reject' });
      else if (claim.disposition === 'rewrite') await decideClaim(ctx, claim.id, { action: 'approve', rewriteText: 'Watch a Sunday session fill the week.' });
      else await decideClaim(ctx, claim.id, { action: 'approve' });
    }
    await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
    const nora = await createPresenter(ctx, { template: 'organizer' });
    await approvePresenterVersion(ctx, nora.version.id);
    const campaign = await createCampaign(ctx, {
      productId: product.id,
      offerVersionId: corrected.offer.id,
      presenterVersionId: nora.version.id,
      primaryOutcome: 'sales',
      starterCreatives: true,
    });
    const worked = (await getCampaign(ctx, campaign.id))!.creatives.find((c) => c.angle === 'worked_example')!;
    const first = await draftScript(ctx, worked.id);
    const edited = await editScript(ctx, first.id, { captionCopy: `${first.captionCopy} (sample)` });
    const approved = await approveScript(ctx, edited.id);

    // The approved script exports as text; both revisions are kept.
    const exported = await latestApprovedRevision(ctx, worked.id);
    expect(exported?.id).toBe(approved.id);
    const text = scriptTextOf(exported!.storyboard, { captionCopy: exported!.captionCopy, ctaText: exported!.ctaText, disclosureText: exported!.disclosureText });
    expect(text).toContain('Monday Map');
    expect(text).toContain('$12');
    expect((await listScriptRevisions(ctx, worked.id)).map((r) => r.revisionNo).sort()).toEqual([1, 2]);
  });

  it('missing rights: no public sample without the owner’s grant', async () => {
    const { ctx, drain } = await setupEvidence({ name: 'I2 rights' });
    const { product } = await importPlanner(ctx, drain);
    await expect(renderSamplePage(ctx, { productId: product.id, page: 4 })).rejects.toMatchObject({ code: 'missing_rights' });
    expect(await listSampleAssets(ctx, product.id)).toEqual([]);
  });

  it('rejected claim: a storyboard that relies on it cannot be approved', async () => {
    const m = await setupMondayMap({ name: 'I2 claims' });
    const rev = await draftScript(m.ctx, m.worked.id);
    const rejected = m.byText('Save five hours every week.').id;
    const scenes = rev.storyboard.map((s, i) => (i === 1 ? { ...s, claimIds: [...s.claimIds, rejected] } : s));
    const edited = await editScript(m.ctx, rev.id, { scenes });
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'claim_not_approved' });
  });

  it('invalid destination: a tracked link to a destination that cannot work is refused', async () => {
    const m = await setupMondayMap({ name: 'I2 links' });
    const make = (url: string) => createLink(m.ctx, { campaignId: m.campaign.id, placementCode: 'P1', destination: { kind: 'external', url } });
    await expect(make('ftp://seller.example.com/monday-map')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(make('http://127.0.0.1/checkout')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(make('https://seller.example.com/buy?email=jane@example.com')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(
      createLink(m.ctx, { campaignId: m.campaign.id, placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: 'lp_doesnotexist0000' } }),
    ).rejects.toMatchObject({ code: 'invalid_destination' });
  });
});
