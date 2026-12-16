import { and, eq } from 'drizzle-orm';
import { products, simulatorRecords } from '@/db/schema';
import type { LandingContent, WorkspaceSettings } from '@/db/types';
import { randomToken } from '@/lib/ids';
import { createAsset, publicCtx, runPendingJobs, type Ctx } from '@/server/core';
import { getOrder, ingestPaymentEvent, startCheckout } from '@/server/commerce';
import { registerCommerceJobs } from '@/server/commerce/jobs';
import type { MockPaymentEvent } from '@/server/providers/payments';
import {
  addLandingPageVersion,
  createLandingPage,
  createLink,
  establishSession,
  publishLandingPageVersion,
  resolveRedirect,
} from '@/server/traffic';
import { createTestWorkspace, type TestClock } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestOfferVersion, createTestProduct } from '../helpers/records';

export const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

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

export interface Shop {
  ctx: Ctx;
  clock: TestClock;
  productId: string;
  offerId: string;
  campaignId: string;
  creativeId: string;
  pageId: string;
  pageSlug: string;
  versionA: string;
  versionB: string;
  linkSlug: string;
  linkId: string;
  assetId: string;
}

/**
 * The Monday Map shop of T1: product with a private PDF, approved $12 offer, campaign C1,
 * creative B03, a landing page whose version B is live, and link L1 to it (placement P1).
 */
export async function setupShop(
  clock: TestClock,
  opts: { name?: string; settings?: Partial<WorkspaceSettings>; isDemo?: boolean } = {},
): Promise<Shop> {
  const { ctx } = await createTestWorkspace({ name: opts.name ?? 'Monday Map shop', now: clock.now, settings: opts.settings, isDemo: opts.isDemo });
  const productId = await createTestProduct(ctx, 'Monday Map');
  const offerId = await createTestOfferVersion(ctx, productId);
  const asset = await createAsset(ctx, {
    kind: 'source_file',
    label: 'Monday Map.pdf',
    bytes: new TextEncoder().encode('%PDF-1.7 Monday Map edition 2'),
    mime: 'application/pdf',
    productId,
  });
  await ctx.db((tx) => tx.update(products).set({ deliverableAssetId: asset.id, status: 'active' }).where(eq(products.id, productId)));
  const campaignId = await createTestCampaign(ctx, productId);
  const creativeId = await createTestCreative(ctx, campaignId);
  const suffix = randomToken(6);
  const created = await createLandingPage(ctx, { productId, offerVersionId: offerId, content: content(), slug: `mm-${suffix}` });
  await publishLandingPageVersion(ctx, created.version.id);
  const b = await addLandingPageVersion(ctx, created.page.id, { content: content({ order: ['sample', 'headline', 'cta'] }), label: 'B' });
  const page = await publishLandingPageVersion(ctx, b.id);
  const link = await createLink(ctx, {
    campaignId,
    creativeId,
    placementCode: 'P1',
    destination: { kind: 'landing_page', landingPageId: page.id },
    slug: `mm-b03-${suffix}`,
  });
  return {
    ctx,
    clock,
    productId,
    offerId,
    campaignId,
    creativeId,
    pageId: page.id,
    pageSlug: page.slug,
    versionA: created.version.id,
    versionB: b.id,
    linkSlug: link.slug,
    linkId: link.id,
    assetId: asset.id,
  };
}

/** A tap on the tracked link, then the landing page visit. Returns the session reference. */
export async function clickAndVisit(shop: Shop, consent: 'granted' | 'declined' | 'unset' = 'unset'): Promise<{ sessionRef: string; clickId: string | null }> {
  const now = shop.clock.now();
  const redirect = await resolveRedirect(
    { slug: shop.linkSlug, method: 'GET', header: (name) => (name.toLowerCase() === 'user-agent' ? IPHONE_UA : null), now },
    { log: () => undefined },
  );
  if (redirect.kind !== 'redirect') throw new Error(`Link did not redirect: ${redirect.kind}`);
  const clickId = new URL(redirect.location, 'https://studio.example').searchParams.get('c');
  const session = await establishSession({
    slug: shop.pageSlug,
    versionId: shop.versionB,
    clickRef: clickId,
    consent,
    userAgent: IPHONE_UA,
    now,
  });
  if (!session) throw new Error('No session.');
  return { sessionRef: session.sessionRef, clickId };
}

export async function checkout(shop: Shop, sessionRef: string | null, versionId = shop.versionB) {
  const ctx = await publicCtx(shop.ctx.workspaceId, { now: shop.clock.now });
  return startCheckout(ctx, { landingPageVersionId: versionId, sessionRef }, { baseUrl: 'https://studio.example.test' });
}

export async function sessionIdOf(shop: Shop, orderId: string): Promise<string> {
  const detail = await getOrder(shop.ctx, orderId);
  if (!detail?.order.providerSessionId) throw new Error('No provider session.');
  return detail.order.providerSessionId;
}

/** Deliver a signed mock event to the webhook intake, as the route does. */
export async function deliver(shop: Shop, event: MockPaymentEvent) {
  return ingestPaymentEvent('mock', event.rawBody, event.headers, { now: shop.clock.now() });
}

export async function drain(shop: Shop): Promise<number> {
  registerCommerceJobs();
  return runPendingJobs({ now: shop.clock.now });
}

/** Change the simulated checkout behind an order (to inject a provider-side mismatch). */
export async function tamperMockSession(shop: Shop, sessionId: string, patch: Record<string, unknown>): Promise<void> {
  await shop.ctx.db(async (tx) => {
    const where = and(
      eq(simulatorRecords.workspaceId, shop.ctx.workspaceId),
      eq(simulatorRecords.provider, 'mock_payments'),
      eq(simulatorRecords.kind, 'session'),
      eq(simulatorRecords.key, sessionId),
    );
    const [row] = await tx.select().from(simulatorRecords).where(where).limit(1);
    if (!row) throw new Error('No simulated session.');
    await tx.update(simulatorRecords).set({ data: { ...row.data, ...patch } }).where(where);
  });
}
