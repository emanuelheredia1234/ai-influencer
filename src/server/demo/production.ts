/**
 * Shared production steps of the sample: the landing page, the simulated Upload-Post account,
 * and "one video, end to end": approved storyboard → finished clips (simulated renders, each
 * reserved and settled through the budget) → quality review → approved render → tracked link →
 * a direct post on the simulated TikTok account.
 */
import {
  approveRender,
  approveScript,
  draftScript,
  HUMAN_ITEMS,
  requestRender,
  runQualityCheck,
  setChecklistItem,
  type Campaign,
  type Render,
} from '@/server/creative';
import {
  approvePublication,
  createPublication,
  createPublishingProfile,
  getPublication,
  listAccounts,
  releasePublication,
  runAccessTest,
} from '@/server/distribution';
import {
  addLandingPageVersion,
  createLandingPage,
  createLink,
  publishLandingPageVersion,
  type LandingPage,
  type Link,
} from '@/server/traffic';
import { ConflictError } from '@/lib/errors';
import { MINUTE } from '@/lib/time';
import type { Seed } from './context';
import type { MondayMap } from './product';

export interface Video {
  creativeId: string;
  code: string;
  angle: 'product_tour' | 'worked_example';
  scriptRevisionId: string;
  render: Render;
  link: Link;
  publicationId: string;
}

export interface SamplePage {
  page: LandingPage;
  versionA: string;
  /** Created and published later (December), see `publishVersionB`. */
  versionB: string | null;
}

const LANDING_CONTENT = {
  headline: 'Plan meals and errands together',
  subhead: 'Monday Map, edition 2: a six-page printable weekly planner.',
  bullets: [{ text: 'Dinner and errand columns on the same page' }, { text: 'Six printable pages, delivered as a PDF' }],
  ctaLabel: 'Get the planner',
  deliveryNote: 'Instant PDF download after payment.',
  sampleCaption: 'Page 4: dinner and errand columns (approved sample).',
  faq: [{ q: 'Is this a physical product?', a: 'No. You receive a printable PDF to print at home.' }],
};

function content(mm: MondayMap, order: ('headline' | 'sample' | 'contents' | 'cta' | 'faq')[], showPrice: boolean) {
  return {
    ...LANDING_CONTENT,
    showPrice,
    bullets: LANDING_CONTENT.bullets.map((b) => ({ ...b })),
    faq: LANDING_CONTENT.faq.map((f) => ({ ...f })),
    order,
    sampleAssetIds: [mm.sampleAssetId],
  };
}

/**
 * Version A of the landing page: headline first, sample below the contents. With `showPrice`
 * false the page copy never states the price (checkout still resolves it on the server), so the
 * page is not one of the drafts a price change holds.
 */
export async function createSamplePage(seed: Seed, mm: MondayMap, pageSlug: string, opts: { showPrice: boolean }): Promise<SamplePage> {
  const input = { productId: mm.product.id, offerVersionId: mm.offer.id, label: 'A', content: content(mm, ['headline', 'contents', 'sample', 'cta', 'faq'], opts.showPrice) };
  let created: Awaited<ReturnType<typeof createLandingPage>>;
  try {
    created = await createLandingPage(seed.ctx, { ...input, slug: pageSlug });
  } catch (error) {
    // Page addresses are global; if a real page already uses this one, take a generated one.
    if (!(error instanceof ConflictError)) throw error;
    created = await createLandingPage(seed.ctx, input);
  }
  const page = await publishLandingPageVersion(seed.ctx, created.version.id, { reason: 'First version of the Monday Map page.' });
  return { page, versionA: created.version.id, versionB: null };
}

/** Version B: the real preview above the first purchase button (X1), made the live version. */
export async function publishVersionB(seed: Seed, mm: MondayMap, sample: SamplePage): Promise<SamplePage> {
  const version = await addLandingPageVersion(seed.ctx, sample.page.id, { label: 'B', content: content(mm, ['sample', 'headline', 'cta', 'contents', 'faq'], false) });
  const page = await publishLandingPageVersion(seed.ctx, version.id, { reason: 'Move the real preview above the first purchase button (X1).' });
  return { page, versionA: sample.versionA, versionB: version.id };
}

const tiktokOf = new WeakMap<Seed, string>();

/**
 * The simulated Upload-Post profile and its TikTok account, proven by a private access test
 * before anything is posted directly (D1). Done once per seed.
 */
export async function publishingAccount(seed: Seed, renderId: string): Promise<string> {
  const known = tiktokOf.get(seed);
  if (known) return known;
  await createPublishingProfile(seed.ctx, 'mondaymap-sample');
  const tiktok = (await listAccounts(seed.ctx)).find((a) => a.platform === 'tiktok');
  if (!tiktok) throw new Error('Demo seed: the simulated TikTok account is missing.');
  await runAccessTest(seed.ctx, tiktok.id, { renderId });
  await settle(seed, 8);
  tiktokOf.set(seed, tiktok.id);
  return tiktok.id;
}

async function settle(seed: Seed, rounds: number): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    seed.clock.advance(30_000);
    await seed.drain();
  }
}

export interface VideoInput {
  campaign: Campaign;
  creative: { id: string; code: string; angle: string };
  page: LandingPage;
  placementCode: string;
  /** Short address prefix of the tracked link, e.g. `mm` → /go/mm-b01. */
  slugPrefix: string;
  clips: number;
  post: { title: string; text: string };
}

export async function produceVideo(seed: Seed, input: VideoInput): Promise<Video> {
  const { ctx } = seed;
  const { campaign, creative } = input;
  const draft = await draftScript(ctx, creative.id);
  const approved = await approveScript(ctx, draft.id, 'Storyboard approved (sample).');
  // The quality review checks the tracked destination, so the link exists before it runs.
  const linkInput = {
    campaignId: campaign.id,
    creativeId: creative.id,
    placementCode: input.placementCode,
    channel: 'tiktok',
    destination: { kind: 'landing_page' as const, landingPageId: input.page.id },
    utm: { source: 'tiktok', medium: 'social', campaign: campaign.code.toLowerCase(), content: creative.code.toLowerCase() },
  };
  let link: Link;
  try {
    link = await createLink(ctx, { ...linkInput, slug: `${input.slugPrefix}-${creative.code.toLowerCase()}` });
  } catch (error) {
    // Short addresses are global; if a real link already uses this one, take a generated one.
    if (!(error instanceof ConflictError)) throw error;
    link = await createLink(ctx, linkInput);
  }

  // Finished clips across all attempts, $2.50 each (B3): every render reserves, then settles.
  let render: Render | null = null;
  for (let i = 0; i < input.clips; i++) {
    const result = await requestRender(ctx, approved.id);
    if (result.blocked) throw new Error(`Demo seed: render blocked (${result.hold?.code}): ${result.hold?.message}`);
    seed.clock.advance(5 * MINUTE);
    await seed.drain();
    render = result.render;
  }
  const review = await runQualityCheck(ctx, render!.id);
  for (const item of HUMAN_ITEMS) {
    await setChecklistItem(ctx, review.id, {
      key: item.key,
      status: item.key === 'audio_rights' ? 'na' : 'pass',
      note: item.key === 'audio_rights' ? 'Captions only, no music.' : undefined,
    });
  }
  await approveRender(ctx, render!.id, 'Approved for release (sample).');

  const accountId = await publishingAccount(seed, render!.id);
  const { publication } = await createPublication(ctx, {
    creativeId: creative.id,
    connectedAccountId: accountId,
    channel: 'tiktok',
    placementCode: input.placementCode,
    mode: 'direct',
    title: input.post.title,
    postText: `${input.post.text} Ad for Monday Map • AI presenter`,
    linkId: link.id,
  });
  await approvePublication(ctx, publication.id, 'Approved for release (sample).');
  await releasePublication(ctx, publication.id);
  await settle(seed, 8);
  const after = await getPublication(ctx, publication.id);
  if (!after || !['published', 'verified'].includes(after.publication.status)) {
    throw new Error(`Demo seed: post ${creative.code} is ${after?.publication.status ?? 'missing'}, not published.`);
  }
  return {
    creativeId: creative.id,
    code: creative.code,
    angle: creative.angle as Video['angle'],
    scriptRevisionId: approved.id,
    render: render!,
    link,
    publicationId: publication.id,
  };
}
