import { orders } from '@/db/schema';
import type { LandingContent, WorkspaceSettings } from '@/db/types';
import { newId, randomToken } from '@/lib/ids';
import type { Ctx } from '@/server/core';
import {
  createLandingPage,
  establishSession,
  publishLandingPageVersion,
  resolveRedirect,
  type ClickWriter,
  type LandingPage,
  type LandingPageVersion,
} from '@/server/traffic';
import { createTestWorkspace, type TestClock } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestOfferVersion, createTestProduct } from '../helpers/records';

export const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
export const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export function headers(map: Record<string, string>): (name: string) => string | null {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase()) ?? null;
}

export function content(overrides: Partial<LandingContent> = {}): LandingContent {
  return {
    headline: 'Plan meals and errands together',
    subhead: 'A six-page printable planner.',
    order: ['headline', 'sample', 'contents', 'cta', 'faq'],
    bullets: [{ text: 'Dinner and errand columns on one page' }],
    sampleAssetIds: [],
    ctaLabel: 'Get the planner',
    showPrice: true,
    faq: [],
    ...overrides,
  };
}

export interface Fixture {
  ctx: Ctx;
  productId: string;
  offerId: string;
  campaignId: string;
  creativeId: string;
  page: LandingPage;
  version: LandingPageVersion;
}

/** A workspace with a product, an approved offer, a campaign, a creative and a published page. */
export async function setupWorkspace(clock: TestClock, settings: Partial<WorkspaceSettings> = {}, name = 'Traffic test'): Promise<Fixture> {
  const { ctx } = await createTestWorkspace({ name, now: clock.now, settings });
  const productId = await createTestProduct(ctx, 'Monday Map');
  const offerId = await createTestOfferVersion(ctx, productId);
  const campaignId = await createTestCampaign(ctx, productId);
  const creativeId = await createTestCreative(ctx, campaignId);
  const created = await createLandingPage(ctx, { productId, offerVersionId: offerId, content: content(), slug: `mm-${randomToken(6)}` });
  const page = await publishLandingPageVersion(ctx, created.version.id);
  return { ctx, productId, offerId, campaignId, creativeId, page, version: created.version };
}

export async function click(slug: string, now: Date, opts: { ua?: string; method?: string; writer?: ClickWriter; test?: boolean } = {}) {
  return resolveRedirect(
    { slug, method: opts.method ?? 'GET', header: headers({ 'user-agent': opts.ua ?? IPHONE_UA }), testFlag: opts.test, now },
    { writer: opts.writer, log: () => undefined },
  );
}

/** Follow a redirect result to the landing page and open a session there. */
export async function visit(
  page: { slug: string; versionId: string },
  now: Date,
  opts: { clickRef?: string | null; consent?: 'granted' | 'declined' | 'unset'; sessionToken?: string | null; visitorId?: string | null } = {},
) {
  const result = await establishSession({
    slug: page.slug,
    versionId: page.versionId,
    clickRef: opts.clickRef ?? null,
    consent: opts.consent ?? 'unset',
    sessionToken: opts.sessionToken ?? null,
    visitorId: opts.visitorId ?? null,
    userAgent: IPHONE_UA,
    now,
  });
  if (!result) throw new Error('No session was established.');
  return result;
}

export function clickIdFrom(location: string): string | null {
  return new URL(location, 'https://studio.example').searchParams.get('c');
}

export async function insertOrder(
  ctx: Ctx,
  input: { productId: string; offerId: string; paidAt: Date | null; isTest?: boolean; refundedMinor?: number; number?: string },
): Promise<string> {
  const id = newId('order');
  await ctx.db((tx) =>
    tx.insert(orders).values({
      id,
      workspaceId: ctx.workspaceId,
      number: input.number ?? `MM-${randomToken(5)}`,
      publicToken: randomToken(32),
      intentKey: randomToken(16),
      productId: input.productId,
      offerVersionId: input.offerId,
      amountMinor: 1200,
      currency: 'USD',
      status: input.paidAt ? 'paid' : 'pending',
      refundedMinor: input.refundedMinor ?? 0,
      provider: 'mock',
      isTest: input.isTest ?? false,
      paidAt: input.paidAt,
    }),
  );
  return id;
}
