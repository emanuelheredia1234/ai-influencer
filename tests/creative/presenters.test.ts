import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@/lib/errors';
import { approveBudget, getValidApproval } from '@/server/core';
import {
  affordableCount,
  approvePresenterVersion,
  characterRevisionLabel,
  createCampaign,
  createPresenter,
  createPresenterVersion,
  decideAssignment,
  getPresenter,
  listAssignments,
  listCampaigns,
  listPresenters,
  presenterVersionHash,
  proposePresenters,
  saveAssignment,
} from '@/server/creative';
import { registerCreativeJobs } from '@/server/creative/jobs';
import { registerCreativeSimulators } from '@/server/creative/simulators';
import { createProduct, grantRights, revokeRights } from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';
import { createTestOfferVersion } from '../helpers/records';

async function setup(opts: { isDemo?: boolean } = {}) {
  registerCreativeJobs();
  registerCreativeSimulators();
  const clock = fixedClock('2026-12-10T17:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now, isDemo: opts.isDemo });
  const product = await createProduct(ws.ctx, { name: 'Monday Map', mode: 'promotion', kind: 'document' });
  return { ...ws, clock, product };
}

describe('creative: presenters and character revisions (P1–P3, P5, H2, L4)', () => {
  useTestDb();

  it('creates Nora from the organizer template as "Character revision 01"; only the owner approves', async () => {
    const { ctx } = await setup();
    const { presenter, version } = await createPresenter(asRole(ctx, 'editor'), { template: 'organizer' });
    expect(presenter).toMatchObject({ name: 'Nora', code: 'N1', archetype: 'organizer', isFictional: true, status: 'active' });
    expect(characterRevisionLabel(presenter.name, version.revisionNo)).toBe('Nora / Character revision 01');
    expect(version).toMatchObject({ status: 'draft', voiceMode: 'captions_only' });
    expect(version.appearance).toContain('dark bob, green sweater, daylight desk');
    expect(version.sourceMaterialRule).toContain('may not invent fields');

    await expect(approvePresenterVersion(asRole(ctx, 'editor'), version.id)).rejects.toThrow(ForbiddenError);
    // A fictional host with captions only needs no rights grant.
    const approved = await approvePresenterVersion(ctx, version.id);
    expect(approved.status).toBe('approved');
    expect(await getValidApproval(ctx, 'presenter_version', version.id, presenterVersionHash(presenter, approved))).not.toBeNull();
    expect((await getPresenter(ctx, presenter.id))!.current!.id).toBe(version.id);

    const eli = await createPresenter(ctx, { template: 'explainer' });
    const june = await createPresenter(ctx, { template: 'skeptic' });
    expect([eli.presenter.code, june.presenter.code]).toEqual(['E1', 'J1']);
    expect((await listPresenters(ctx)).map((p) => p.name).sort()).toEqual(['Eli', 'June', 'Nora']);
  });

  it('a licensed voice needs an active rights grant; a new voice needs a fresh review (P3)', async () => {
    const { ctx } = await setup();
    const { presenter, version } = await createPresenter(ctx, { template: 'organizer', voiceMode: 'licensed_voice' });
    await expect(approvePresenterVersion(ctx, version.id)).rejects.toMatchObject({ code: 'missing_rights' });
    const { grant } = await grantRights(ctx, { kind: 'voice', subjectType: 'presenter_version', subjectId: version.id, grantor: 'Voice studio', source: 'License #42', allowedUse: 'Narration of product demos' });
    const approved = await approvePresenterVersion(ctx, version.id);
    expect(approved.voiceGrantId).toBe(grant.id);

    // Same voice, new appearance: the voice grant carries over.
    const v2 = await createPresenterVersion(ctx, presenter.id, { appearance: 'Adult presenter, dark bob, blue sweater, daylight desk.' });
    expect(v2).toMatchObject({ revisionNo: 2, voiceGrantId: grant.id });
    await expect(approvePresenterVersion(ctx, v2.id)).resolves.toMatchObject({ status: 'approved' });

    // A different voice drops it: fresh rights review.
    const v3 = await createPresenterVersion(ctx, presenter.id, { voiceStyle: 'Bright and fast, a new licensed voice.' });
    expect(v3.voiceGrantId).toBeNull();
    await expect(approvePresenterVersion(ctx, v3.id)).rejects.toMatchObject({ code: 'missing_rights' });

    // A real likeness also needs a grant.
    const real = await createPresenter(ctx, { name: 'Dana', isFictional: false });
    await expect(approvePresenterVersion(ctx, real.version.id)).rejects.toMatchObject({ code: 'missing_rights' });

    // Revoking the voice license holds the approved revision that relies on it.
    await revokeRights(ctx, grant.id, 'License ended.');
    expect((await getPresenter(ctx, presenter.id))!.versions.find((v) => v.id === version.id)!.status).toBe('on_hold');
  });

  it('proposes 1, 3, 5 or 10 presenters and reduces the count to what the budget can test (H2)', async () => {
    const { ctx, product } = await setup();
    expect(affordableCount(10, 750, 250)).toBe(3);
    expect(affordableCount(5, 100_000, 250)).toBe(5);
    expect(affordableCount(3, null, 250)).toBe(1);

    // No budget approved for the month: one proposal, and the reason says why.
    const none = await proposePresenters(ctx, { productId: product.id, count: 3 });
    expect(none).toMatchObject({ requestedCount: 3, count: 1 });
    expect(none.reducedBecause).toContain('No budget');
    expect(none.proposals.map((p) => [p.presenter.name, p.presenter.status, p.version.status])).toEqual([['Nora', 'proposed', 'draft']]);

    // $7.50 left: three test clips at $2.50.
    await approveBudget(ctx, { period: '2026-12', capMinor: 9900, fixedMinor: 9150 });
    const three = await proposePresenters(ctx, { productId: product.id, count: 10 });
    expect(three.count).toBe(3);
    expect(three.reducedBecause).toContain('3 test clips');
    expect(three.proposals.map((p) => [p.presenter.name, p.presenter.archetype, p.reused])).toEqual([
      ['Nora', 'organizer', true],
      ['Eli', 'explainer', false],
      ['June', 'skeptic', false],
    ]);
    expect(three.proposals.every((p) => p.presenter.isFictional)).toBe(true);
    await expect(proposePresenters(ctx, { productId: product.id, count: 4 })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('pairs a host with an offer; the owner approves; an expired review shows as expired (L4)', async () => {
    const { ctx, product, clock } = await setup();
    const { presenter } = await createPresenter(ctx, { template: 'organizer' });
    const pairing = await saveAssignment(asRole(ctx, 'editor'), {
      presenterId: presenter.id,
      productId: product.id,
      audience: 'People who plan the week on paper (hypothesis)',
      angle: 'worked_example',
      commercialRelationship: 'seller_owned',
      allowedChannels: ['tiktok', 'instagram'],
      reviewExpiresAt: new Date(clock.now().getTime() + 86_400_000),
    });
    expect(pairing.status).toBe('proposed');
    await expect(decideAssignment(asRole(ctx, 'editor'), pairing.id, 'approved')).rejects.toThrow(ForbiddenError);
    await decideAssignment(ctx, pairing.id, 'approved');
    expect((await listAssignments(ctx, { productId: product.id }))[0]).toMatchObject({ status: 'approved', allowedChannels: ['tiktok', 'instagram'] });
    clock.advance(2 * 86_400_000);
    expect((await listAssignments(ctx, { productId: product.id }))[0]!.status).toBe('expired');
  });

  it('a campaign selects one offer version, one presenter version and a primary outcome, with a short code (L1)', async () => {
    const { ctx, product } = await setup();
    const offerId = await createTestOfferVersion(ctx, product.id);
    const { version } = await createPresenter(ctx, { template: 'organizer' });
    const c1 = await createCampaign(ctx, { productId: product.id, offerVersionId: offerId, presenterVersionId: version.id, primaryOutcome: 'sales', budgetCapMinor: 3000 });
    const c2 = await createCampaign(ctx, { productId: product.id, offerVersionId: offerId, presenterVersionId: version.id, primaryOutcome: 'traffic' });
    expect([c1.code, c2.code]).toEqual(['C1', 'C2']);
    expect(c1).toMatchObject({ status: 'preview', budgetCapMinor: 3000, name: 'Monday Map C1' });
    expect(c1.plan).toMatchObject({ costCeilingMinor: 3000, priorities: [{ title: 'Six product tours' }, { title: 'Six worked examples' }], stopDate: '2027-01-07' });
    const list = await listCampaigns(ctx);
    expect(list.map((c) => [c.code, c.productName, c.presenterName, c.creativeCount, c.productionCostMinor])).toEqual([
      ['C2', 'Monday Map', 'Nora', 0, null],
      ['C1', 'Monday Map', 'Nora', 0, null],
    ]);
    await expect(
      createCampaign(ctx, { productId: product.id, offerVersionId: 'offer_missing', presenterVersionId: version.id, primaryOutcome: 'sales' }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });
});
