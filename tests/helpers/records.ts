import {
  campaigns,
  creatives,
  landingPageVersions,
  landingPages,
  links,
  offerVersions,
  presenterVersions,
  presenters,
  products,
  publications,
  scriptRevisions,
} from '@/db/schema';
import { newId } from '@/lib/ids';
import type { Ctx } from '@/server/core/context';

/**
 * Minimal rows of other domains, for core tests that need something to hold, approve or
 * budget for. Only required columns are filled in.
 */
export async function createTestProduct(ctx: Ctx, name = 'Monday Map'): Promise<string> {
  const id = newId('product');
  await ctx.db((tx) => tx.insert(products).values({ id, workspaceId: ctx.workspaceId, name, slug: id, createdBy: 'test' }));
  return id;
}

export async function createTestOfferVersion(
  ctx: Ctx,
  productId: string,
  status: (typeof offerVersions.$inferInsert)['status'] = 'approved',
): Promise<string> {
  const id = newId('offerVersion');
  await ctx.db((tx) =>
    tx.insert(offerVersions).values({
      id,
      workspaceId: ctx.workspaceId,
      productId,
      versionNo: Math.floor(Math.random() * 1_000_000),
      status,
      title: 'Monday Map, edition 2',
      priceMinor: 1200,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestCampaign(
  ctx: Ctx,
  productId: string,
  opts: { status?: (typeof campaigns.$inferInsert)['status']; budgetCapMinor?: number | null } = {},
): Promise<string> {
  const id = newId('campaign');
  await ctx.db((tx) =>
    tx.insert(campaigns).values({
      id,
      workspaceId: ctx.workspaceId,
      productId,
      name: 'Launch',
      code: id,
      status: opts.status ?? 'active',
      budgetCapMinor: opts.budgetCapMinor ?? null,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestCreative(
  ctx: Ctx,
  campaignId: string,
  status: (typeof creatives.$inferInsert)['status'] = 'draft',
): Promise<string> {
  const id = newId('creative');
  await ctx.db((tx) =>
    tx.insert(creatives).values({
      id,
      workspaceId: ctx.workspaceId,
      campaignId,
      code: id,
      angle: 'worked_example',
      title: 'Worked example',
      status,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestScriptRevision(
  ctx: Ctx,
  creativeId: string,
  status: (typeof scriptRevisions.$inferInsert)['status'] = 'approved',
): Promise<string> {
  const id = newId('scriptRevision');
  await ctx.db((tx) =>
    tx.insert(scriptRevisions).values({
      id,
      workspaceId: ctx.workspaceId,
      creativeId,
      revisionNo: Math.floor(Math.random() * 1_000_000),
      contentHash: `hash-${id}`,
      status,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestPublication(
  ctx: Ctx,
  campaignId: string,
  creativeId: string,
  status: (typeof publications.$inferInsert)['status'] = 'approved',
): Promise<string> {
  const id = newId('publication');
  await ctx.db((tx) =>
    tx.insert(publications).values({
      id,
      workspaceId: ctx.workspaceId,
      campaignId,
      creativeId,
      renderId: 'rnd_test',
      channel: 'tiktok',
      placementCode: 'P1',
      disclosure: { aiGenerated: true, commercial: 'own_brand', onScreenLabel: 'Ad for Monday Map • AI presenter' },
      contentHash: `hash-${id}`,
      idempotencyKey: id,
      status,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestLandingPage(
  ctx: Ctx,
  productId: string,
  offerVersionId: string,
  status: (typeof landingPages.$inferInsert)['status'] = 'published',
): Promise<string> {
  const id = newId('landingPage');
  await ctx.db((tx) =>
    tx
      .insert(landingPages)
      .values({ id, workspaceId: ctx.workspaceId, productId, offerVersionId, slug: id, status, createdBy: 'test' }),
  );
  return id;
}

export async function createTestLink(ctx: Ctx, status: (typeof links.$inferInsert)['status'] = 'active'): Promise<string> {
  const id = newId('link');
  await ctx.db((tx) =>
    tx.insert(links).values({
      id,
      workspaceId: ctx.workspaceId,
      slug: id,
      code: 'L1',
      destinationKind: 'external',
      destinationUrl: 'https://seller.example.test/monday-map',
      utm: { source: 'tiktok', medium: 'social', campaign: 'c1' },
      status,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestLandingPageVersion(
  ctx: Ctx,
  landingPageId: string,
  status: (typeof landingPageVersions.$inferInsert)['status'] = 'approved',
): Promise<string> {
  const id = newId('landingPageVersion');
  await ctx.db((tx) =>
    tx.insert(landingPageVersions).values({
      id,
      workspaceId: ctx.workspaceId,
      landingPageId,
      versionNo: Math.floor(Math.random() * 1_000_000),
      label: 'A',
      content: {
        headline: 'Plan meals and errands together',
        order: ['headline', 'sample', 'cta'],
        bullets: [],
        sampleAssetIds: [],
        ctaLabel: 'Get the planner',
        showPrice: true,
        faq: [],
      },
      contentHash: `hash-${id}`,
      status,
      createdBy: 'test',
    }),
  );
  return id;
}

export async function createTestPresenterVersion(
  ctx: Ctx,
  status: (typeof presenterVersions.$inferInsert)['status'] = 'approved',
): Promise<string> {
  const presenterId = newId('presenter');
  const id = newId('presenterVersion');
  await ctx.db(async (tx) => {
    await tx
      .insert(presenters)
      .values({ id: presenterId, workspaceId: ctx.workspaceId, name: 'Nora', code: presenterId, createdBy: 'test' });
    await tx
      .insert(presenterVersions)
      .values({ id, workspaceId: ctx.workspaceId, presenterId, revisionNo: 1, status, createdBy: 'test' });
  });
  return id;
}
