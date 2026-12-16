/**
 * Seeds the Monday Map month (REQUIREMENTS M5, B4) with direct inserts into the other domains'
 * tables, so measurement can be tested on its own: 18 paid $12 orders (6 credited to the
 * product tour, 10 to the worked example, 2 unlinked; one tour order fully refunded), $0.65
 * fee each, 12 clips at $2.50 (6 per approach) settled through the budget, $30 shared tools,
 * 24,000 / 500 / 400 / 50 funnel and 360 distinct visitors.
 */
import { eq } from 'drizzle-orm';
import { attributions, clicks, creatives, events, ledgerEntries, links, orders, paymentEvents, platformMetrics, sessionClicks, visitorSessions } from '@/db/schema';
import { DAY, HOUR } from '@/lib/time';
import { newId, randomToken } from '@/lib/ids';
import { approveBudget, reserveCost, settleCost, type Ctx } from '@/server/core';
import { createTestWorkspace, type TestClock } from '../helpers/factories';
import {
  createTestCampaign,
  createTestCreative,
  createTestLandingPage,
  createTestOfferVersion,
  createTestPresenterVersion,
  createTestProduct,
  createTestPublication,
} from '../helpers/records';

export const PERIOD = '2026-12';
/** "Now" for the seeded month: late December, after the last order. */
export const NOW = '2026-12-20T18:00:00.000Z';

export interface Seeded {
  ctx: Ctx;
  productId: string;
  offerId: string;
  campaignId: string;
  pageId: string;
  tour: { creativeId: string; linkId: string; presenterVersionId: string };
  worked: { creativeId: string; linkId: string; presenterVersionId: string };
  orderIds: string[];
}

interface CreativeSpec {
  angle: 'product_tour' | 'worked_example';
  views: number;
  humanClicks: number;
  excludedClicks: number;
  sessions: number;
  visitors: number;
  starts: number;
}

const TOUR: CreativeSpec = {
  angle: 'product_tour',
  views: 18000,
  humanClicks: 300,
  excludedClicks: 5,
  sessions: 240,
  visitors: 216,
  starts: 24,
};
const WORKED: CreativeSpec = {
  angle: 'worked_example',
  views: 6000,
  humanClicks: 200,
  excludedClicks: 3,
  sessions: 160,
  visitors: 144,
  starts: 26,
};

const at = (base: string, ms: number) => new Date(new Date(base).getTime() + ms);

async function seedCreative(ctx: Ctx, s: { campaignId: string; pageId: string; spec: CreativeSpec; title: string }) {
  const creativeId = await createTestCreative(ctx, s.campaignId, 'published');
  const presenterVersionId = await createTestPresenterVersion(ctx);
  await ctx.db((tx) => tx.update(creatives).set({ angle: s.spec.angle, title: s.title, presenterVersionId }).where(eq(creatives.id, creativeId)));
  const linkId = newId('link');
  const day0 = '2026-12-02T15:00:00.000Z';
  await ctx.db(async (tx) => {
    await tx.insert(links).values({
      id: linkId,
      workspaceId: ctx.workspaceId,
      slug: `mm-${randomToken(8).toLowerCase()}`,
      code: s.spec.angle === 'product_tour' ? 'L1' : 'L2',
      campaignId: s.campaignId,
      creativeId,
      placement: 'profile_link',
      kind: 'placement',
      destinationKind: 'landing_page',
      landingPageId: s.pageId,
      utm: {
        source: 'tiktok',
        medium: 'social',
        campaign: 'c1',
        content: s.spec.angle,
      },
      createdBy: 'test',
    });
    const clickRows = Array.from({ length: s.spec.humanClicks + s.spec.excludedClicks }, (_, i) => ({
      id: newId('click'),
      workspaceId: ctx.workspaceId,
      linkId,
      occurredAt: at(day0, i * 40 * 60_000),
      classification: (i < s.spec.humanClicks ? 'human' : i % 2 ? 'bot' : 'preview') as 'human' | 'bot' | 'preview',
      device: 'mobile' as const,
    }));
    await tx.insert(clicks).values(clickRows);
    const sessionRows = Array.from({ length: s.spec.sessions }, (_, i) => ({
      id: newId('visitorSession'),
      workspaceId: ctx.workspaceId,
      tokenHash: randomToken(32),
      visitorKey: `${s.spec.angle}-${i % s.spec.visitors}`,
      landingPageId: s.pageId,
      firstClickId: clickRows[i]!.id,
      lastClickId: clickRows[i]!.id,
      consent: 'granted' as const,
      device: 'mobile' as const,
      startedAt: at(day0, i * 40 * 60_000 + 60_000),
      lastSeenAt: at(day0, i * 40 * 60_000 + 120_000),
    }));
    await tx.insert(visitorSessions).values(sessionRows);
    await tx.insert(sessionClicks).values(
      sessionRows.map((row, i) => ({
        id: newId('sessionClick'),
        workspaceId: ctx.workspaceId,
        sessionId: row.id,
        clickId: clickRows[i]!.id,
        linkId,
        occurredAt: clickRows[i]!.occurredAt,
      })),
    );
    await tx.insert(events).values(
      sessionRows.slice(0, s.spec.starts).map((row) => ({
        id: newId('event'),
        workspaceId: ctx.workspaceId,
        sessionId: row.id,
        landingPageId: s.pageId,
        linkId,
        type: 'checkout_start' as const,
        clientEventId: randomToken(20),
        occurredAt: at(row.startedAt.toISOString(), 90_000),
      })),
    );
  });
  const publicationId = await createTestPublication(ctx, s.campaignId, creativeId, 'published');
  await ctx.db((tx) =>
    tx.insert(platformMetrics).values([
      // An earlier capture is superseded by the latest one: views are lifetime aggregates.
      {
        id: newId('platformMetric'),
        workspaceId: ctx.workspaceId,
        publicationId,
        capturedAt: new Date('2026-12-10T12:00:00Z'),
        views: Math.round(s.spec.views / 3),
      },
      {
        id: newId('platformMetric'),
        workspaceId: ctx.workspaceId,
        publicationId,
        capturedAt: new Date('2026-12-19T12:00:00Z'),
        views: s.spec.views,
      },
    ]),
  );
  return { creativeId, linkId, presenterVersionId };
}

export interface OrderSpec {
  credit:
    | {
        kind: 'creative';
        creativeId: string;
        linkId: string;
        campaignId: string;
      }
    | { kind: 'profile'; campaignId: string; linkId: string }
    | { kind: 'none' };
  refundedMinor?: number;
  amountMinor?: number;
  currency?: string;
  paidAt: Date;
}

/** One paid order with its ledger postings (sale, fee, refund), attribution and payment events. */
export async function seedOrder(ctx: Ctx, s: { productId: string; offerId: string; spec: OrderSpec }): Promise<string> {
  const orderId = newId('order');
  const amount = s.spec.amountMinor ?? 1200;
  const currency = s.spec.currency ?? 'USD';
  const refunded = s.spec.refundedMinor ?? 0;
  const credit = s.spec.credit;
  await ctx.db(async (tx) => {
    await tx.insert(orders).values({
      id: orderId,
      workspaceId: ctx.workspaceId,
      number: `MM-${randomToken(6)}`,
      publicToken: randomToken(24),
      intentKey: randomToken(16),
      productId: s.productId,
      offerVersionId: s.offerId,
      amountMinor: amount,
      currency,
      status: 'paid',
      refundedMinor: refunded,
      provider: 'mock',
      feeMinor: 65,
      feeLabel: 'observed',
      paidAt: s.spec.paidAt,
    });
    await tx.insert(attributions).values({
      id: newId('attribution'),
      workspaceId: ctx.workspaceId,
      orderId,
      ruleVersion: 'last-click-7d.v1',
      creditKind: credit.kind,
      label: credit.kind === 'none' ? 'unknown' : 'observed',
      linkId: credit.kind === 'none' ? null : credit.linkId,
      campaignId: credit.kind === 'none' ? null : credit.campaignId,
      creativeId: credit.kind === 'creative' ? credit.creativeId : null,
      reason: 'seeded',
      reasonCode: credit.kind === 'creative' ? 'last_click' : credit.kind === 'profile' ? 'profile_click' : 'no_session',
    });
    const common = {
      workspaceId: ctx.workspaceId,
      period: PERIOD,
      occurredAt: s.spec.paidAt,
      currency,
      orderId,
      productId: s.productId,
      campaignId: credit.kind === 'none' ? null : credit.campaignId,
      creativeId: credit.kind === 'creative' ? credit.creativeId : null,
    };
    await tx.insert(ledgerEntries).values([
      {
        ...common,
        id: newId('ledgerEntry'),
        kind: 'sale',
        amountMinor: amount,
        dedupeKey: `sale:${orderId}`,
      },
      {
        ...common,
        id: newId('ledgerEntry'),
        kind: 'processing_fee',
        amountMinor: -65,
        dedupeKey: `fee:${orderId}`,
      },
      ...(refunded > 0
        ? [
            {
              ...common,
              id: newId('ledgerEntry'),
              kind: 'refund' as const,
              amountMinor: -refunded,
              dedupeKey: `refund:${orderId}`,
            },
          ]
        : []),
    ]);
    // Two provider deliveries per order (checkout completed, payment succeeded): the feed.
    await tx.insert(paymentEvents).values(
      ['checkout.completed', 'payment.succeeded'].map((type, i) => ({
        id: newId('paymentEvent'),
        workspaceId: ctx.workspaceId,
        provider: 'mock' as const,
        providerEventId: `evt_${randomToken(16)}`,
        type,
        payload: {},
        signatureVerified: true,
        status: 'processed' as const,
        orderId,
        receivedAt: at(s.spec.paidAt.toISOString(), i * 1000),
      })),
    );
  });
  return orderId;
}

/** The full Monday Map month in a fresh workspace. */
export async function seedMondayMap(clock: TestClock, opts: { name?: string } = {}): Promise<Seeded> {
  const { ctx } = await createTestWorkspace({
    name: opts.name ?? 'Monday Map',
    now: clock.now,
  });
  const productId = await createTestProduct(ctx, 'Monday Map');
  const offerId = await createTestOfferVersion(ctx, productId);
  const campaignId = await createTestCampaign(ctx, productId);
  const pageId = await createTestLandingPage(ctx, productId, offerId);
  const tour = await seedCreative(ctx, {
    campaignId,
    pageId,
    spec: TOUR,
    title: 'Product tour',
  });
  const worked = await seedCreative(ctx, {
    campaignId,
    pageId,
    spec: WORKED,
    title: 'Worked example',
  });

  await approveBudget(ctx, {
    period: PERIOD,
    capMinor: 9900,
    fixedMinor: 3000,
  });
  for (const [i, c] of [...Array(6).fill(tour), ...Array(6).fill(worked)].entries()) {
    const r = await reserveCost(ctx, {
      taskKey: `render:seed:${i}`,
      purpose: 'Finished clip',
      estimateMaxMinor: 250,
      quote: { unitMinor: 250 },
      campaignId,
      creativeId: c.creativeId,
    });
    if (!r.ok) throw new Error(r.hold.message);
    await settleCost(ctx, r.reservation.id, { actualMinor: 250 });
  }

  const specs: OrderSpec[] = [
    ...Array.from(
      { length: 6 },
      (_, i): OrderSpec => ({
        credit: {
          kind: 'creative',
          creativeId: tour.creativeId,
          linkId: tour.linkId,
          campaignId,
        },
        refundedMinor: i === 0 ? 1200 : 0,
        paidAt: new Date(0),
      }),
    ),
    ...Array.from(
      { length: 10 },
      (): OrderSpec => ({
        credit: {
          kind: 'creative',
          creativeId: worked.creativeId,
          linkId: worked.linkId,
          campaignId,
        },
        paidAt: new Date(0),
      }),
    ),
    { credit: { kind: 'none' }, paidAt: new Date(0) },
    { credit: { kind: 'none' }, paidAt: new Date(0) },
  ];
  const orderIds: string[] = [];
  for (const [i, spec] of specs.entries()) {
    orderIds.push(
      await seedOrder(ctx, {
        productId,
        offerId,
        spec: {
          ...spec,
          paidAt: at('2026-12-03T12:00:00.000Z', i * 22 * HOUR),
        },
      }),
    );
  }
  return {
    ctx,
    productId,
    offerId,
    campaignId,
    pageId,
    tour,
    worked,
    orderIds,
  };
}

export const QUIET_GAP = 4 * DAY;
