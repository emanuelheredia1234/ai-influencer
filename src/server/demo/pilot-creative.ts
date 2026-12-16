/**
 * The December pilot's production side (REQUIREMENTS C1–C5, B2, B3, D1–D3): the month's $99
 * budget with $30 of fixed tools, campaign C1 with the product tour (A01) and the worked example
 * (B01), six finished clips per approach at $2.50, approved renders, landing page version B made
 * live, one tracked link per placement and one post per video on the simulated TikTok account.
 */
import { approveBudget } from '@/server/core';
import { createCampaign, defaultPlan, getCampaign, setCampaignStatus, type Campaign } from '@/server/creative';
import type { LandingPage } from '@/server/traffic';
import { PILOT, PILOT_PERIOD, TIMELINE } from './constants';
import type { Seed } from './context';
import { recordPlatformViews } from './historical-writes';
import type { MondayMap } from './product';
import { produceVideo, publishVersionB, type SamplePage, type Video } from './production';

export type PilotVideo = Video;

export interface Pilot {
  campaign: Campaign;
  page: LandingPage;
  versionA: string;
  versionB: string;
  tour: PilotVideo;
  worked: PilotVideo;
}

/** Campaign C1 of the pilot, created at setup (in November) and run in December. */
export async function createPilotCampaign(seed: Seed, mm: MondayMap): Promise<Campaign> {
  if (!mm.nora) throw new Error('Demo seed: Nora is missing.');
  return createCampaign(seed.ctx, {
    productId: mm.product.id,
    offerVersionId: mm.offer.id,
    presenterVersionId: mm.nora.version.id,
    primaryOutcome: 'sales',
    name: 'Monday Map pilot: product tour vs worked example',
    plan: defaultPlan(PILOT.clipCostMinor, TIMELINE.pilotSetup, PILOT.currency),
    starterCreatives: true,
  });
}

export async function seedPilotProduction(seed: Seed, mm: MondayMap, campaign: Campaign, sample: SamplePage): Promise<Pilot> {
  const { ctx } = seed;
  await seed.moveTo(TIMELINE.pilotSetup);
  await approveBudget(ctx, { period: PILOT_PERIOD, capMinor: PILOT.capMinor, fixedMinor: PILOT.fixedMinor });
  await setCampaignStatus(ctx, campaign.id, 'active');
  const live = await publishVersionB(seed, mm, sample);

  const detail = await getCampaign(ctx, campaign.id);
  const tour = detail?.creatives.find((c) => c.angle === 'product_tour');
  const worked = detail?.creatives.find((c) => c.angle === 'worked_example');
  if (!tour || !worked) throw new Error('Demo seed: campaign C1 has no starter videos.');

  const tourVideo = await produceVideo(seed, {
    campaign,
    creative: tour,
    page: live.page,
    placementCode: 'P1',
    slugPrefix: 'mm',
    clips: PILOT.clipsPerApproach,
    post: { title: 'What is inside Monday Map', text: 'Two columns, one week: dinner and errands on the same page.' },
  });
  const workedVideo = await produceVideo(seed, {
    campaign,
    creative: worked,
    page: live.page,
    placementCode: 'P2',
    slugPrefix: 'mm',
    clips: PILOT.clipsPerApproach,
    post: { title: 'Plan Thursday dinner first', text: 'What needs to happen before Thursday dinner?' },
  });

  return { campaign, page: live.page, versionA: live.versionA, versionB: live.versionB!, tour: tourVideo, worked: workedVideo };
}

/** The platforms' view counts of the two posts, captured near the end of the month. */
export async function recordPilotViews(seed: Seed, pilot: Pilot): Promise<void> {
  await seed.moveTo(TIMELINE.viewsCapturedAt);
  await recordPlatformViews(seed.ctx, { publicationId: pilot.tour.publicationId, views: PILOT.tour.views, channel: 'tiktok' });
  await recordPlatformViews(seed.ctx, { publicationId: pilot.worked.publicationId, views: PILOT.worked.views, channel: 'tiktok' });
}
