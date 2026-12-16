/**
 * The presenter comparison of REQUIREMENTS H1, in its own sample workspace ("Presenter
 * comparison (sample)", December 2026) so it never mixes into the Monday Map pilot's figures.
 * Three sample presenters (Expert, Relatable Friend, Motivator) each present the same worked
 * example of Monday Map in one campaign:
 *
 *   Expert            42,000 views ·   840 clicks · 34 orders · $185 media → $200.90
 *   Relatable Friend  68,000 views · 1,020 clicks · 21 orders ·  $25 media → $213.35
 *   Motivator        120,000 views ·   720 clicks · 12 orders ·  $30 media → $106.20
 *
 * $12 per sale, $0.65 fee per paid order, no refunds, every order linked. Contribution excludes
 * fixed costs and labor; the narrow $12.45 gap between the top two calls for another comparison.
 *
 * Every order goes through the real flow (tracked click → page session → checkout → mock
 * payment), so attribution and the ledger come from the domains; the other clicks and visits of
 * the month are written in bulk (see `historical-writes.ts`). Media cost beyond the one rendered
 * clip is reserved and settled through the month's budget as production of that video.
 */
import { approveBudget, reserveCost, settleCost } from '@/server/core';
import {
  approvePresenterVersion,
  createCampaign,
  createCreative,
  createPresenter,
  defaultPlan,
  setCampaignStatus,
  type Campaign,
} from '@/server/creative';
import { DAY, HOUR, MINUTE } from '@/lib/time';
import { COMPARISON, COMPARISON_PERIOD, COMPARISON_SESSION_SHARE, PILOT, TIMELINE } from './constants';
import type { Seed } from './context';
import { recordBulkTraffic, recordPlatformViews } from './historical-writes';
import { seedMondayMap } from './product';
import { createSamplePage, produceVideo, type Video } from './production';
import { paySampleCheckout, phoneAgent, startSampleCheckout, visit } from './visits';

export interface Comparison {
  campaign: Campaign;
  videos: { key: string; name: string; presenterId: string; presenterVersionId: string; video: Video }[];
}

const SHARED_PROFILE = {
  appearance: 'Adult presenter at a daylight desk with the printed planner; one overhead shot of the page.',
  voiceStyle: 'Captions only; concise and practical. No personal success stories.',
  sourceMaterialRule: 'Use the approved export of page 4 only; may highlight a cell, never invent fields or show the full paid file.',
  continuityCheck: 'Check face, hands, colors and on-screen text against the saved references.',
};

export async function seedComparison(seed: Seed): Promise<Comparison> {
  const { ctx } = seed;
  await seed.moveTo(TIMELINE.comparisonSetup);
  const mm = await seedMondayMap(seed, { presenters: false });
  const sample = await createSamplePage(seed, mm, 'monday-map-comparison-sample', { showPrice: true });
  await approveBudget(ctx, { period: COMPARISON_PERIOD, capMinor: COMPARISON.capMinor, fixedMinor: COMPARISON.fixedMinor });

  const hosts: { key: string; name: string; presenterId: string; versionId: string }[] = [];
  for (const p of COMPARISON.presenters) {
    const created = await createPresenter(ctx, {
      name: p.name,
      archetype: 'custom',
      tagline: p.tagline,
      viewerSees: `${p.name} walks through the same worked example on page 4 (sample presenter).`,
      whenToTest: 'Presenter comparison with matched offer, placement, length, time slots and brief (H1).',
      isFictional: true,
      ...SHARED_PROFILE,
    });
    await approvePresenterVersion(ctx, created.version.id, 'Approved for the presenter comparison (sample).');
    hosts.push({ key: p.key, name: p.name, presenterId: created.presenter.id, versionId: created.version.id });
  }

  const campaign = await createCampaign(ctx, {
    productId: mm.product.id,
    offerVersionId: mm.offer.id,
    presenterVersionId: hosts[0]!.versionId,
    primaryOutcome: 'sales',
    name: 'Presenter comparison: Expert, Relatable Friend, Motivator (sample)',
    plan: defaultPlan(PILOT.clipCostMinor, seed.clock.now(), PILOT.currency),
  });
  await setCampaignStatus(ctx, campaign.id, 'active');

  const videos: Comparison['videos'] = [];
  for (const [i, host] of hosts.entries()) {
    const creative = await createCreative(ctx, { campaignId: campaign.id, angle: 'worked_example', title: `${host.name}: worked example`, presenterVersionId: host.versionId });
    const video = await produceVideo(seed, {
      campaign,
      creative,
      page: sample.page,
      placementCode: `P${i + 1}`,
      slugPrefix: 'pc',
      clips: 1,
      post: { title: 'Plan Thursday dinner first', text: `${host.name} plans Thursday dinner and the grocery run on one page.` },
    });
    videos.push({ key: host.key, name: host.name, presenterId: host.presenterId, presenterVersionId: host.versionId, video });

    // The rest of this presenter's media cost (footage, voice and edits), settled as production.
    const spec = COMPARISON.presenters.find((p) => p.key === host.key)!;
    const extra = spec.mediaCostMinor - PILOT.clipCostMinor;
    if (extra > 0) {
      const reserved = await reserveCost(ctx, {
        taskKey: `demo:comparison-media:${host.key}`,
        purpose: `${host.name} media for the presenter comparison (sample)`,
        estimateMaxMinor: extra,
        quote: { basis: 'Sample media cost of the presenter comparison', unitMinor: extra },
        provider: 'sample',
        campaignId: campaign.id,
        creativeId: creative.id,
        presenterId: host.presenterId,
      });
      if (!reserved.ok) throw new Error(`Demo seed: comparison media held (${reserved.hold.code}).`);
      await settleCost(ctx, reserved.reservation.id, { actualMinor: extra, memo: `${host.name} media (sample)` });
    }
  }

  // Orders: every one through the real flow, interleaved in time across the three videos.
  const start = TIMELINE.comparisonStart.getTime();
  const span = TIMELINE.comparisonEnd.getTime() - start;
  const buys = videos.flatMap((v, vi) => {
    const spec = COMPARISON.presenters.find((p) => p.key === v.key)!;
    return Array.from({ length: spec.orders }, (_, i) => ({ at: start + Math.floor(((i + 0.2 + vi * 0.3) / spec.orders) * span), video: v.video, i }));
  });
  buys.sort((a, b) => a.at - b.at);
  let lastDay = -1;
  for (const buy of buys) {
    seed.clock.set(new Date(buy.at));
    const day = Math.floor(buy.at / DAY);
    if (day !== lastDay) {
      await seed.drain();
      lastDay = day;
    }
    const v = await visit(seed, { linkSlug: buy.video.link.slug, pageSlug: sample.page.slug, versionId: sample.versionA, userAgent: phoneAgent(buy.i) });
    seed.clock.advance(2 * MINUTE);
    const orderId = await startSampleCheckout(seed, { versionId: sample.versionA, sessionRef: v.sessionRef });
    seed.clock.advance(3 * MINUTE);
    await paySampleCheckout(seed, orderId);
  }

  // The clicks and visits that did not buy, spread over the same weeks.
  for (const v of videos) {
    const spec = COMPARISON.presenters.find((p) => p.key === v.key)!;
    const extraClicks = spec.clicks - spec.orders;
    const extraSessions = Math.round(spec.clicks * COMPARISON_SESSION_SHARE) - spec.orders;
    await recordBulkTraffic(ctx, {
      linkId: v.video.link.id,
      landingPageId: sample.page.id,
      clickTimes: Array.from({ length: extraClicks }, (_, i) => new Date(start + Math.floor(((i + 0.5) / extraClicks) * span) + 11 * MINUTE)),
      sessions: extraSessions,
    });
  }

  await seed.moveTo(new Date(TIMELINE.comparisonEnd.getTime() + HOUR));
  for (const v of videos) {
    const spec = COMPARISON.presenters.find((p) => p.key === v.key)!;
    await recordPlatformViews(ctx, { publicationId: v.video.publicationId, views: spec.views, channel: 'tiktok' });
  }
  return { campaign, videos };
}
