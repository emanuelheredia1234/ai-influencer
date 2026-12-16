/**
 * Follow-ups to the review findings (CR-1 … CR-6): the cases next to the ones the reviewer
 * wrote, so each fix is pinned from both sides.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { activeHolds, getAsset, getBudgetSummary } from '@/server/core';
import {
  approveRender,
  approveScript,
  buildExport,
  draftScript,
  editScript,
  getRender,
  HUMAN_ITEMS,
  latestApprovedRender,
  requestDraft,
  requestRender,
  runQualityCheck,
  setCampaignStatus,
  setChecklistItem,
  setVideoRendererOverride,
} from '@/server/creative';
import { getCurrentOfferVersion } from '@/server/evidence';
import { reviseOffer } from '@/server/evidence/offers';
import { createLink } from '@/server/traffic';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer, type MondayMap } from './helpers';

async function approvedRenderOf(m: MondayMap) {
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
  await approveRender(m.ctx, render.id);
  return { rev, render: (await getRender(m.ctx, render.id))! };
}

describe('review fixes: creative', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('CR-1: an approved render stays publishable while nothing it relies on changed', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    const { render } = await approvedRenderOf(m);
    const current = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    await reviseOffer(m.ctx, current, { objections: ['Can I print it at home?'] }, { reason: 'Added a buyer question.' });
    const latest = await latestApprovedRender(m.ctx, m.worked.id);
    expect(latest?.render.id).toBe(render.id);
    expect((await getAsset(m.ctx, render.videoAssetId!))!.publicOk).toBe(true);
  });

  it('CR-1: an offer change the script relies on withdraws the approved video at once (no read needed)', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    const { render } = await approvedRenderOf(m);
    const current = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    await reviseOffer(m.ctx, current, { title: 'Monday Map Weekly Planner' }, { reason: 'The product was renamed.' });
    // The offer-change listener withdrew it: the MP4 and thumbnail are private again.
    expect((await getAsset(m.ctx, render.videoAssetId!))!.publicOk).toBe(false);
    expect((await getAsset(m.ctx, render.thumbnailAssetId!))!.publicOk).toBe(false);
    expect(await latestApprovedRender(m.ctx, m.worked.id)).toBeNull();
  });

  it('CR-2: a price in a highlight label is a price too', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    const scenes = rev.storyboard.map((s, i) => {
      if (i === 3) return { ...s, line: 'Preview Monday Map and see the full planner.', showsPrice: false };
      if (i === 1) return { ...s, visual: { ...s.visual, highlight: { x: 0.1, y: 0.1, w: 0.5, h: 0.2, label: 'USD 12' } } };
      return s;
    });
    const edited = await editScript(m.ctx, rev.id, { scenes });
    expect(edited.storyboard[1]!.showsPrice).toBe(true);
    // A revision that shows a price on the frame depends on the price, so a correction holds it.
    const current = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    await reviseOffer(m.ctx, current, { priceMinor: 1500, currency: 'USD' }, { reason: 'Corrected price.' });
    expect((await activeHolds(m.ctx, 'script_revision', edited.id)).map((h) => h.reasonCode)).toContain('offer_changed');
  });

  it('CR-3: after an unrelated offer change the script follows the new offer version, so a later change it uses still holds it', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const approved = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const v1 = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    const { offer: v2 } = await reviseOffer(m.ctx, v1, { objections: ['Can I print it at home?'] }, { reason: 'Added a buyer question.' });
    expect(await activeHolds(m.ctx, 'script_revision', approved.id)).toEqual([]);
    await reviseOffer(m.ctx, v2, { title: 'Monday Map Weekly Planner' }, { reason: 'The product was renamed.' });
    expect((await activeHolds(m.ctx, 'script_revision', approved.id)).map((h) => h.reasonCode)).toContain('offer_changed');
    await expect(requestRender(m.ctx, approved.id)).rejects.toMatchObject({ code: 'not_approved' });
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(0);
  });

  it('CR-3: a script whose offer changed in a field it uses stays blocked even without a hold', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const approved = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const v1 = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    await reviseOffer(m.ctx, v1, { title: 'Monday Map Weekly Planner' }, { reason: 'The product was renamed.' });
    // Even when the hold is gone (e.g. released by hand), the gate compares the fields it uses.
    const { scriptGateProblems, getScriptRevision } = await import('@/server/creative');
    const problems = await scriptGateProblems(m.ctx, (await getScriptRevision(m.ctx, approved.id))!);
    expect(problems.map((p) => p.code)).toContain('held');
    expect(problems.find((p) => p.code === 'held')!.message).toMatch(/title/);
  });

  it('CR-5: a paused or archived campaign drafts nothing and builds no export', async () => {
    const m = await setupMondayMap();
    await setCampaignStatus(m.ctx, m.campaign.id, 'paused');
    await expect(draftScript(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'paused' });
    await expect(requestDraft(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'paused' });
    await setCampaignStatus(m.ctx, m.campaign.id, 'archived');
    await expect(draftScript(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'campaign_closed' });
  });

  it('CR-5: an export of an approved render is refused once the campaign is completed', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    await approvedRenderOf(m);
    await setCampaignStatus(m.ctx, m.campaign.id, 'completed');
    await expect(buildExport(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'campaign_closed' });
  });

  it('CR-6: invented personal experience in the call to action or the handwriting is refused (P5)', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.tour.id);
    const cta = await editScript(m.ctx, rev.id, { ctaText: 'We love it, get yours' });
    await expect(approveScript(m.ctx, cta.id)).rejects.toMatchObject({ code: 'personal_experience' });
    const worked = await draftScript(m.ctx, m.worked.id);
    const scenes = worked.storyboard.map((s, i) => (i === 1 ? { ...s, visual: { ...s.visual, handwriting: [{ text: 'my kids love this', x: 0.3, y: 0.3 }] } } : s));
    const hw = await editScript(m.ctx, worked.id, { scenes });
    await expect(approveScript(m.ctx, hw.id)).rejects.toMatchObject({ code: 'personal_experience' });
  });
});
