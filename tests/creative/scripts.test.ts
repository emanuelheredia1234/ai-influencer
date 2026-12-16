import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@/lib/errors';
import { activeHolds, createAsset, getValidApproval, listAttention, listDependencies } from '@/server/core';
import {
  approveScript,
  diffLines,
  draftScript,
  editScript,
  getScriptRevision,
  latestApprovedRevision,
  listScriptRevisions,
  scriptGateProblems,
} from '@/server/creative';
import { setCheckoutPrice } from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { setupMondayMap } from './helpers';

describe('creative: script revisions and approval gates (C1–C3, C6, D3, D4, P5)', () => {
  useTestDb();

  it('drafts the twenty-second worked example of C2 from the simulator, with its dependencies', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    expect(rev).toMatchObject({ revisionNo: 1, status: 'draft', origin: 'ai', disclosureText: 'Ad for Monday Map • AI presenter', offerVersionId: m.offer.id });
    expect(rev.storyboard.map((s) => [s.startMs, s.endMs, s.line])).toEqual([
      [0, 3000, 'What needs to happen before Thursday dinner?'],
      [3000, 8000, 'Put dinner on the calendar first.'],
      [8000, 14000, 'Then put the grocery run one day earlier.'],
      [14000, 20000, 'Preview Monday Map and see the full $12 planner.'],
    ]);
    expect(rev.storyboard[0]!.onScreen).toBe('Cropped sample of the planner. Ad and AI presenter labels visible');
    expect(rev.storyboard[1]!.visual).toMatchObject({ kind: 'sample_page', assetId: m.sample.asset.id, page: 4, handwriting: [{ text: 'Tacos' }] });
    expect(rev.storyboard[2]!.visual.handwriting?.map((h) => h.text)).toEqual(['Tacos', 'Pick up tortillas']);
    expect(rev.storyboard[3]).toMatchObject({ showsPrice: true, visual: { kind: 'offer_card' } });
    const layout = m.byText('Plan meals and errands together.').id;
    const contents = m.byText('A six-page printable planner.').id;
    expect(rev.evidenceClaimIds.sort()).toEqual([layout, contents].sort());
    expect(rev.scriptText).toContain('0–3 s');
    expect(rev.captionCopy).not.toMatch(/\$/);

    const deps = await listDependencies(m.ctx, { dependentType: 'script_revision', dependentId: rev.id });
    expect(deps).toEqual(
      expect.arrayContaining([
        { type: 'claim', id: layout },
        { type: 'claim', id: contents },
        { type: 'offer_field', id: m.offer.id, key: 'price' },
        { type: 'offer_field', id: m.offer.id, key: 'title' },
        { type: 'asset', id: m.sample.asset.id },
        { type: 'rights_grant', id: m.grant.id },
        { type: 'presenter_version', id: m.nora.version.id },
      ]),
    );
    // The owner's queue asks for a review before any render is paid for.
    const review = (await listAttention(m.ctx)).find((a) => a.code === 'approval_request' && a.subjectId === rev.id);
    expect(review).toMatchObject({ kind: 'review', actionLabel: 'Open storyboard' });

    // The same storyboard again from a fresh draft: deterministic.
    const again = await draftScript(m.ctx, m.worked.id);
    expect(again.contentHash).toBe(rev.contentHash);
    expect((await getScriptRevision(m.ctx, rev.id))!.status).toBe('superseded');
    expect(again.revisionNo).toBe(2);
  });

  it('only the owner approves, and approval binds to the exact content', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.tour.id);
    await expect(approveScript(asRole(m.ctx, 'editor'), rev.id)).rejects.toThrow(ForbiddenError);
    const approved = await approveScript(m.ctx, rev.id);
    expect(approved.status).toBe('approved');
    expect(await getValidApproval(m.ctx, 'script_revision', rev.id, rev.contentHash)).not.toBeNull();
    expect((await latestApprovedRevision(m.ctx, m.tour.id))!.id).toBe(rev.id);
  });

  it('refuses a claim that is not usable', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    const rejected = m.byText('Save five hours every week.').id;
    const scenes = rev.storyboard.map((s, i) => (i === 1 ? { ...s, claimIds: [...s.claimIds, rejected] } : s));
    const edited = await editScript(m.ctx, rev.id, { scenes });
    expect(edited.evidenceClaimIds).toContain(rejected);
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'claim_not_approved' });
  });

  it('refuses a scene that shows an asset not approved for public renders', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    const privatePage = await createAsset(m.ctx, { kind: 'sample_page', label: 'page 5', bytes: Buffer.from('png'), mime: 'image/png', productId: m.product.id, pageNo: 5 });
    const scenes = rev.storyboard.map((s, i) => (i === 2 ? { ...s, visual: { ...s.visual, assetId: privatePage.id, page: 5 } } : s));
    const edited = await editScript(m.ctx, rev.id, { scenes });
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'asset_not_public' });
    const problems = await scriptGateProblems(m.ctx, edited);
    expect(problems.map((p) => [p.code, p.sceneId])).toEqual([['asset_not_public', 's3']]);
  });

  it('refuses a missing or incomplete disclosure, and one that does not start at the first scene', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    const noLabel = await editScript(m.ctx, rev.id, { disclosureText: '' });
    await expect(approveScript(m.ctx, noLabel.id)).rejects.toMatchObject({ code: 'missing_disclosure' });
    const noAi = await editScript(m.ctx, noLabel.id, { disclosureText: 'Ad for Monday Map' });
    await expect(approveScript(m.ctx, noAi.id)).rejects.toMatchObject({ code: 'missing_disclosure' });
    const fixed = await editScript(m.ctx, noAi.id, { disclosureText: 'Ad for Monday Map • AI presenter' });
    await expect(approveScript(m.ctx, fixed.id)).resolves.toMatchObject({ status: 'approved' });
  });

  it('refuses a personal success story from a fictional presenter (P5)', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.tour.id);
    const scenes = rev.storyboard.map((s, i) => (i === 0 ? { ...s, line: 'I use this every Sunday and it changed my week.' } : s));
    const edited = await editScript(m.ctx, rev.id, { scenes });
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'personal_experience' });
  });

  it('refuses a price while price copy is suppressed; a draft without the price can be approved', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    // The draft states the price, so the conflict holds it.
    expect((await activeHolds(m.ctx, 'script_revision', rev.id)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    await expect(approveScript(m.ctx, rev.id)).rejects.toMatchObject({ code: 'held' });

    // An edit made while the price is suppressed that still states it is refused by the price gate.
    const stillPriced = await editScript(m.ctx, rev.id, { changeNote: 'Tightened wording.' });
    await expect(approveScript(m.ctx, stillPriced.id)).rejects.toMatchObject({ code: 'price_suppressed' });

    const scenes = stillPriced.storyboard.map((s, i) => (i === 3 ? { ...s, line: 'Preview Monday Map and see the full planner.', showsPrice: false } : s));
    const noPrice = await editScript(m.ctx, stillPriced.id, { scenes });
    const deps = await listDependencies(m.ctx, { dependentType: 'script_revision', dependentId: noPrice.id });
    expect(deps.some((d) => d.type === 'offer_field' && d.key === 'price')).toBe(false);
    await expect(approveScript(m.ctx, noPrice.id)).resolves.toMatchObject({ status: 'approved' });
  });

  it('an edit expires the approval: the new revision needs its own (D3)', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    await approveScript(m.ctx, rev.id);
    const scenes = rev.storyboard.map((s, i) => (i === 1 ? { ...s, line: 'Put Thursday dinner on the page first.' } : s));
    const edited = await editScript(asRole(m.ctx, 'editor'), rev.id, { scenes, changeNote: 'Clearer second line.' });
    expect(edited).toMatchObject({ revisionNo: 2, status: 'draft', origin: 'owner' });
    expect(edited.contentHash).not.toBe(rev.contentHash);
    expect((await getScriptRevision(m.ctx, rev.id))!.status).toBe('superseded');
    expect(await getValidApproval(m.ctx, 'script_revision', rev.id, rev.contentHash)).toBeNull();
    expect(await getValidApproval(m.ctx, 'script_revision', edited.id, edited.contentHash)).toBeNull();
    expect(await latestApprovedRevision(m.ctx, m.worked.id)).toBeNull();
    expect((await listScriptRevisions(m.ctx, m.worked.id)).map((r) => [r.revisionNo, r.status])).toEqual([
      [2, 'draft'],
      [1, 'superseded'],
    ]);
    const diff = diffLines(rev.scriptText, edited.scriptText);
    expect(diff.filter((d) => d.kind === 'removed').map((d) => d.text)).toEqual(['Line: Put dinner on the calendar first.']);
    expect(diff.filter((d) => d.kind === 'added').map((d) => d.text)).toEqual(['Line: Put Thursday dinner on the page first.']);
  });
});
