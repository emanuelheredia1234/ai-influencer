/**
 * Portfolio (REQUIREMENTS I1, L1, L5, L6).
 *
 * Per product and campaign: the chosen outcome, costs and revenue by currency. Different
 * currencies and goal types are never added together. Common costs (shared operating tools and
 * anything not tied to a product) are counted once for the workspace and allocated across
 * products with a stated rule, so the products plus nothing else add up to the ledger total.
 */
import type { EvidenceLabel, PrimaryOutcome } from '@/db/types';
import { allocate } from '@/lib/money';
import { requireRole, type Ctx } from '@/server/core';
import { salesSummary } from '@/server/commerce';
import { listProducts } from '@/server/evidence';
import { funnelCounts } from '@/server/traffic';
import { bucketOf, sumBucket, type BucketPosting } from './buckets';
import { weakestLabel } from './calc';
import { loadMonth, resolvePeriod, type Month } from './month';

export const OUTCOME_LABELS: Record<PrimaryOutcome, string> = {
  sales: 'Paid orders',
  subscriptions: 'Paid subscriptions',
  leads: 'Qualified leads',
  traffic: 'Tracked clicks',
  awareness: 'Platform views',
};

export interface MoneyLine {
  currency: string;
  /** Sales and approved commission, less refunds and fees. */
  revenueMinor: number;
  /** Production and other listed costs (positive magnitude). */
  costsMinor: number;
  netMinor: number;
  evidence: EvidenceLabel;
}

export interface PortfolioCampaign {
  id: string;
  code: string;
  name: string;
  status: string;
  outcome: PrimaryOutcome;
  outcomeLabel: string;
  /** The chosen outcome's count, or null when the studio cannot observe it. */
  outcomeValue: number | null;
  outcomeEvidence: EvidenceLabel;
  money: MoneyLine[];
}

export interface PortfolioProduct {
  id: string;
  name: string;
  mode: string;
  campaigns: PortfolioCampaign[];
  /** Postings of the product not credited to any of its campaigns (e.g. unlinked orders). */
  unassigned: MoneyLine[];
  /** Everything of the product, per currency, before common costs. */
  total: MoneyLine[];
  /**
   * This product's share of the common costs, per currency (signed, ≤ 0). Labeled modeled: the
   * split follows the allocation rule, an assumption, not a recorded fact per product.
   */
  commonShare: {
    currency: string;
    amountMinor: number;
    evidence: EvidenceLabel;
  }[];
}

export interface PortfolioView {
  period: string;
  products: PortfolioProduct[];
  common: {
    currency: string;
    amountMinor: number;
    items: string[];
    evidence: EvidenceLabel;
  }[];
  allocationRule: string;
  /** Per currency: the ledger total, equal to the products plus the common costs. */
  totals: {
    currency: string;
    afterListedCostsMinor: number;
    reconciles: boolean;
    evidence: EvidenceLabel;
  }[];
  notes: string[];
}

export const ALLOCATION_RULE =
  'Common costs (shared operating tools and costs not tied to one product) are counted once for the workspace and split across products by their share of paid orders this month; with no orders, evenly.';

function moneyLines(postings: BucketPosting[]): MoneyLine[] {
  const byCurrency = new Map<string, BucketPosting[]>();
  for (const p of postings) byCurrency.set(p.currency.toUpperCase(), [...(byCurrency.get(p.currency.toUpperCase()) ?? []), p]);
  return [...byCurrency.entries()].map(([currency, of]) => {
    const sum = sumBucket(of);
    const revenueMinor = sum.salesMinor - sum.refundsMinor - sum.feesMinor;
    return {
      currency,
      revenueMinor,
      costsMinor: revenueMinor - sum.netMinor,
      netMinor: sum.netMinor,
      evidence: weakestLabel(
        of.map((p) => p.label),
        'observed',
      ),
    };
  });
}

/** Which product and campaign a posting belongs to (null product = common cost). Pure. */
export function placePosting(
  month: Pick<Month, 'credits' | 'creativeById' | 'campaignById'>,
  posting: BucketPosting & { productId: string | null },
  productIds: ReadonlySet<string>,
): { productId: string | null; campaignId: string | null } {
  const bucket = bucketOf(posting, month.credits, new Set(month.creativeById.keys()));
  let campaignId: string | null = null;
  if (bucket.type === 'creative') campaignId = month.creativeById.get(bucket.creativeId)?.campaignId ?? null;
  else if (bucket.type === 'profile' || bucket.type === 'unassigned_production') campaignId = bucket.campaignId;
  else if (bucket.type === 'shared') return { productId: null, campaignId: null };
  const campaign = campaignId ? month.campaignById.get(campaignId) : undefined;
  if (campaign && productIds.has(campaign.productId)) return { productId: campaign.productId, campaignId: campaign.id };
  if (posting.productId && productIds.has(posting.productId)) return { productId: posting.productId, campaignId: null };
  return { productId: null, campaignId: null };
}

export async function portfolio(ctx: Ctx, input: { period?: string | null } = {}): Promise<PortfolioView> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, input.period);
  const month = await loadMonth(ctx, period);
  const products = await listProducts(ctx, { includeArchived: true });
  const productIds = new Set(products.map((p) => p.product.id));

  const placed = month.postings.map((p) => ({
    posting: p,
    ...placePosting(month, p, productIds),
  }));
  const common = placed.filter((p) => p.productId === null);
  const currencies = [...new Set(month.postings.map((p) => p.currency.toUpperCase()))];

  const productViews: PortfolioProduct[] = [];
  for (const summary of products) {
    const product = summary.product;
    const mine = placed.filter((p) => p.productId === product.id);
    const campaignRows: PortfolioCampaign[] = [];
    for (const campaign of month.campaigns.filter((c) => c.productId === product.id)) {
      const postings = mine.filter((p) => p.campaignId === campaign.id).map((p) => p.posting);
      let outcomeValue: number | null = null;
      let outcomeEvidence: EvidenceLabel = 'unknown';
      if (campaign.primaryOutcome === 'sales') {
        const sales = await salesSummary(ctx, {
          period,
          campaignId: campaign.id,
        });
        const counts = await funnelCounts(ctx, {
          period,
          campaignId: campaign.id,
        });
        const paid = sales.byCurrency.reduce((t, f) => t + f.paidOrders, 0);
        // External links only and nothing credited: purchases are not observable (A2).
        if (paid > 0 || counts.sessions !== null) {
          outcomeValue = paid;
          outcomeEvidence = 'observed';
        }
      } else if (campaign.primaryOutcome === 'traffic') {
        const counts = await funnelCounts(ctx, {
          period,
          campaignId: campaign.id,
        });
        outcomeValue = counts.clicks;
        outcomeEvidence = counts.labels.clicks;
      }
      // Subscriptions, leads and awareness need feeds the studio does not have yet: blank.
      if (postings.length === 0 && !['active', 'paused', 'completed', 'on_hold'].includes(campaign.status) && outcomeValue === null) continue;
      campaignRows.push({
        id: campaign.id,
        code: campaign.code,
        name: campaign.name,
        status: campaign.status,
        outcome: campaign.primaryOutcome,
        outcomeLabel: OUTCOME_LABELS[campaign.primaryOutcome],
        outcomeValue,
        outcomeEvidence,
        money: moneyLines(postings),
      });
    }
    if (mine.length === 0 && campaignRows.length === 0 && product.status === 'archived') continue;
    productViews.push({
      id: product.id,
      name: product.name,
      mode: product.mode,
      campaigns: campaignRows,
      unassigned: moneyLines(mine.filter((p) => p.campaignId === null).map((p) => p.posting)),
      total: moneyLines(mine.map((p) => p.posting)),
      commonShare: [],
    });
  }

  // Allocate common costs once per currency, by paid orders per product.
  const commonView: PortfolioView['common'] = [];
  for (const currency of currencies) {
    const of = common.filter((p) => p.posting.currency.toUpperCase() === currency);
    if (of.length === 0) continue;
    const amount = of.reduce((t, p) => t + p.posting.amountMinor, 0);
    commonView.push({
      currency,
      amountMinor: amount,
      items: [...new Set(of.map((p) => p.posting.memo || p.posting.kind))],
      evidence: weakestLabel(
        of.map((p) => p.posting.label),
        'observed',
      ),
    });
    if (productViews.length === 0) continue;
    const weights = productViews.map(
      (pv) => new Set(placed.filter((p) => p.productId === pv.id && p.posting.kind === 'sale' && p.posting.currency.toUpperCase() === currency).map((p) => p.posting.orderId)).size,
    );
    const parts = allocate(amount, weights);
    productViews.forEach((pv, i) =>
      pv.commonShare.push({
        currency,
        amountMinor: parts[i] ?? 0,
        evidence: 'modeled',
      }),
    );
  }

  const totals = currencies.map((currency) => {
    const inCurrency = month.postings.filter((p) => p.currency.toUpperCase() === currency);
    const ledger = inCurrency.reduce((t, p) => t + p.amountMinor, 0);
    const products = productViews.reduce((t, pv) => t + (pv.total.find((m) => m.currency === currency)?.netMinor ?? 0), 0);
    const commonAmount = commonView.find((c) => c.currency === currency)?.amountMinor ?? 0;
    return {
      currency,
      afterListedCostsMinor: ledger,
      reconciles: products + commonAmount === ledger,
      evidence: weakestLabel(
        inCurrency.map((p) => p.label),
        'observed',
      ),
    };
  });

  return {
    period,
    products: productViews,
    common: commonView,
    allocationRule: ALLOCATION_RULE,
    totals,
    notes: [
      'Each campaign is measured by its own chosen outcome; different outcomes are not added together.',
      'Amounts in different currencies are shown separately and never summed.',
      'After listed costs: before taxes, labor and other unlisted costs.',
    ],
  };
}
