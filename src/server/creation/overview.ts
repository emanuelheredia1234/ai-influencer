/**
 * Everything the Ideas page shows, in one read: themes with their evidence, concept cards,
 * samples and demand signals (REQUIREMENTS N1–N7).
 */
import { requireRole, getAsset, type Ctx } from '@/server/core';
import { getCurrentOfferVersion, getProduct, type OfferVersion, type Product } from '@/server/evidence';
import { conceptRoute, listConcepts, repeatedRequests } from './concepts';
import { demandSummary, type DemandSummary } from './demand';
import { countRequests, listThemes, type ThemeWithEvidence } from './themes';
import { SOFTWARE_MEASUREMENT, type Concept, type ConceptRoute, type SampleChecklist, type SampleContent } from './types';

export interface ConceptCard {
  concept: Concept;
  product: Pick<Product, 'id' | 'name' | 'kind' | 'status' | 'mode'>;
  route: ConceptRoute;
  /** Permitted requests behind the concept's theme(s). */
  repeatedRequests: number;
  sample: { assetId: string; slug: string; content: SampleContent; checklist: SampleChecklist | null; builtAt: Date } | null;
  demand: DemandSummary;
  offer: Pick<OfferVersion, 'id' | 'versionNo' | 'status' | 'priceMinor' | 'currency'> | null;
  /** Present for the software route (REQUIREMENTS N7). */
  measurement: typeof SOFTWARE_MEASUREMENT | null;
}

export interface IdeasOverview {
  themes: (ThemeWithEvidence & { conceptId: string | null })[];
  requests: { permitted: number; notPermitted: number; ungrouped: number };
  concepts: ConceptCard[];
}

export async function conceptCard(ctx: Ctx, concept: Concept): Promise<ConceptCard | null> {
  const product = await getProduct(ctx, concept.productId);
  if (!product) return null;
  const route = await conceptRoute(ctx, concept, product);
  const asset = concept.sampleAssetId ? await getAsset(ctx, concept.sampleAssetId) : null;
  const meta = (asset?.meta ?? {}) as { sample?: SampleContent; checklist?: SampleChecklist };
  const offer = await getCurrentOfferVersion(ctx, concept.productId);
  return {
    concept,
    product: { id: product.id, name: product.name, kind: product.kind, status: product.status, mode: product.mode },
    route,
    repeatedRequests: await repeatedRequests(ctx, concept.productId),
    sample:
      asset && concept.sampleSlug && meta.sample
        ? { assetId: asset.id, slug: concept.sampleSlug, content: meta.sample, checklist: meta.checklist ?? null, builtAt: asset.createdAt }
        : null,
    demand: await demandSummary(ctx, concept.productId),
    offer: offer ? { id: offer.id, versionNo: offer.versionNo, status: offer.status, priceMinor: offer.priceMinor, currency: offer.currency } : null,
    measurement: route === 'software' ? SOFTWARE_MEASUREMENT : null,
  };
}

export async function ideasOverview(ctx: Ctx): Promise<IdeasOverview> {
  requireRole(ctx, 'viewer');
  const [themes, requests, concepts] = [await listThemes(ctx), await countRequests(ctx), await listConcepts(ctx)];
  const byProduct = new Map(concepts.map((c) => [c.productId, c.id]));
  const cards: ConceptCard[] = [];
  for (const concept of concepts) {
    const card = await conceptCard(ctx, concept);
    if (card) cards.push(card);
  }
  return {
    themes: themes.map((t) => ({ ...t, conceptId: t.theme.productId ? (byProduct.get(t.theme.productId) ?? null) : null })),
    requests,
    concepts: cards,
  };
}
