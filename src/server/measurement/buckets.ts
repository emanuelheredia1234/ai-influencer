/**
 * Where each ledger posting of a month belongs on the dashboard (REQUIREMENTS M3, L6).
 *
 * The ledger is the source of truth for money (R4). Every posting lands in exactly one bucket,
 * so the bars plus "What the chart excludes" always add up to the ledger's "after listed
 * costs" figure. Order postings follow the order's marketing credit (A5): a creative link puts
 * them under that creative, a shared profile link under its campaign, no link under
 * "unlinked". Pure: no database.
 */
import type { EvidenceLabel } from '@/db/types';
import { partsOfPostings, weakestLabel, type ContributionParts } from './calc';

export interface Credit {
  creditKind: 'creative' | 'profile' | 'none';
  creativeId: string | null;
  campaignId: string | null;
  presenterId: string | null;
}

export interface BucketPosting {
  kind: string;
  amountMinor: number;
  currency: string;
  label: EvidenceLabel;
  orderId: string | null;
  campaignId: string | null;
  creativeId: string | null;
}

export type BucketKey =
  | { type: 'creative'; creativeId: string }
  | { type: 'profile'; campaignId: string | null }
  | { type: 'unlinked' }
  | { type: 'unassigned_production'; campaignId: string | null }
  | { type: 'shared' }
  | { type: 'other' };

/** The bucket of one posting. `credits` holds the stored attribution of each order. */
export function bucketOf(posting: BucketPosting, credits: ReadonlyMap<string, Credit>, knownCreatives: ReadonlySet<string>): BucketKey {
  if (posting.orderId) {
    const credit = credits.get(posting.orderId);
    if (credit?.creditKind === 'creative' && credit.creativeId && knownCreatives.has(credit.creativeId)) {
      return { type: 'creative', creativeId: credit.creativeId };
    }
    if (credit?.creditKind === 'profile') return { type: 'profile', campaignId: credit.campaignId };
    return { type: 'unlinked' };
  }
  if (posting.kind === 'shared_tools') return { type: 'shared' };
  if (posting.kind === 'production') {
    if (posting.creativeId && knownCreatives.has(posting.creativeId)) return { type: 'creative', creativeId: posting.creativeId };
    return { type: 'unassigned_production', campaignId: posting.campaignId };
  }
  return { type: 'other' };
}

export interface MoneyBucket extends ContributionParts {
  /** Signed sum of every posting in the bucket. */
  netMinor: number;
  otherMinor: number;
  /** Distinct orders with a sale posting. */
  saleOrders: number;
  label: EvidenceLabel;
  postings: number;
}

export function emptyBucket(): MoneyBucket {
  return {
    salesMinor: 0,
    refundsMinor: 0,
    feesMinor: 0,
    productionMinor: 0,
    otherMinor: 0,
    netMinor: 0,
    saleOrders: 0,
    label: 'observed',
    postings: 0,
  };
}

/** Add up postings (one currency) into a bucket. */
export function sumBucket(postings: BucketPosting[]): MoneyBucket {
  if (postings.length === 0) return emptyBucket();
  const parts = partsOfPostings(postings);
  const saleOrders = new Set(postings.filter((p) => p.kind === 'sale' && p.orderId).map((p) => p.orderId)).size;
  return {
    ...parts,
    saleOrders,
    label: weakestLabel(
      postings.map((p) => p.label),
      'observed',
    ),
    postings: postings.length,
  };
}

export interface CurrencyBuckets {
  currency: string;
  byCreative: Map<string, BucketPosting[]>;
  profile: BucketPosting[];
  unlinked: BucketPosting[];
  unassignedProduction: BucketPosting[];
  shared: BucketPosting[];
  other: BucketPosting[];
  all: BucketPosting[];
}

/** Split a month's postings by currency, then by bucket. Currencies are never mixed. */
export function bucketPostings(postings: BucketPosting[], credits: ReadonlyMap<string, Credit>, knownCreatives: ReadonlySet<string>, homeCurrency: string): CurrencyBuckets[] {
  const byCurrency = new Map<string, CurrencyBuckets>();
  for (const posting of postings) {
    const currency = posting.currency.toUpperCase();
    let group = byCurrency.get(currency);
    if (!group) {
      group = {
        currency,
        byCreative: new Map(),
        profile: [],
        unlinked: [],
        unassignedProduction: [],
        shared: [],
        other: [],
        all: [],
      };
      byCurrency.set(currency, group);
    }
    group.all.push(posting);
    const bucket = bucketOf(posting, credits, knownCreatives);
    switch (bucket.type) {
      case 'creative':
        group.byCreative.set(bucket.creativeId, [...(group.byCreative.get(bucket.creativeId) ?? []), posting]);
        break;
      case 'profile':
        group.profile.push(posting);
        break;
      case 'unlinked':
        group.unlinked.push(posting);
        break;
      case 'unassigned_production':
        group.unassignedProduction.push(posting);
        break;
      case 'shared':
        group.shared.push(posting);
        break;
      default:
        group.other.push(posting);
    }
  }
  const home = homeCurrency.toUpperCase();
  return [...byCurrency.values()].sort((a, b) => (a.currency === home ? -1 : b.currency === home ? 1 : a.currency.localeCompare(b.currency)));
}
