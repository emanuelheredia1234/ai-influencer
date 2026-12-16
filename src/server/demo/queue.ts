/**
 * The owner's queue of REQUIREMENTS Q3, produced the way it would be in a real workspace:
 *
 * - HELD, Price mismatch: the new checkout preview says $15 while the approved offer (from the
 *   file) is $12. The evidence domain opens the conflict, suppresses price copy and holds the
 *   two drafts that state the price.
 * - REVIEW, Next video test: a new worked-example storyboard (B02) is drafted; its approval
 *   request raises the review item, worded with the month's result.
 * - DONE, Two orders left unassigned: the two paid orders with no supported source link.
 */
import { approvalAttentionKey, upsertAttention } from '@/server/core';
import { createCreative, draftScript } from '@/server/creative';
import { setCheckoutPrice } from '@/server/evidence';
import { formatMoney } from '@/lib/money';
import { PILOT, TIMELINE } from './constants';
import type { Seed } from './context';
import type { Pilot } from './pilot-creative';
import type { PilotSales } from './pilot-traffic';
import type { MondayMap } from './product';

export const UNLINKED_ATTENTION_KEY = 'demo:unlinked_orders';

export interface QueueSeedResult {
  heldDrafts: number;
  nextStoryboardRevisionId: string;
}

export async function seedQueue(seed: Seed, input: { mm: MondayMap; pilot: Pilot; sales: PilotSales }): Promise<QueueSeedResult> {
  const { ctx } = seed;
  const { mm, pilot, sales } = input;

  await seed.moveTo(TIMELINE.priceCheckAt);
  const price = await setCheckoutPrice(ctx, mm.product.id, {
    priceMinor: PILOT.checkoutPreviewPriceMinor,
    currency: PILOT.currency,
    sourceNote: 'New checkout preview from the seller (sample).',
  });

  await seed.moveTo(TIMELINE.nextStoryboardAt);
  const next = await createCreative(ctx, { campaignId: pilot.campaign.id, angle: 'worked_example', title: 'Worked example: Sunday grocery run' });
  const revision = await draftScript(ctx, next.id);
  // The review item of that approval request, worded with the month's result (Q3).
  const workedContribution = PILOT.worked.paid * (PILOT.priceMinor - 65) - PILOT.clipsPerApproach * PILOT.clipCostMinor;
  await upsertAttention(ctx, {
    kind: 'review',
    code: 'approval_request',
    title: 'Next video test',
    body: `Worked examples earned ${formatMoney(workedContribution, PILOT.currency)} after direct costs. Review one new storyboard before paying for a render.`,
    actionLabel: 'Open storyboard',
    actionHref: `/app/campaigns/${pilot.campaign.id}?tab=scripts&creative=${next.id}`,
    dedupeKey: approvalAttentionKey('script_revision', revision.id),
    subjectType: 'script_revision',
    subjectId: revision.id,
    campaignId: pilot.campaign.id,
    productId: mm.product.id,
  });

  await upsertAttention(ctx, {
    kind: 'done',
    code: 'unlinked_orders',
    title: `${sales.unlinkedOrderIds.length === 2 ? 'Two' : sales.unlinkedOrderIds.length} orders left unassigned`,
    body: 'The ledger includes both paid orders. The system found no supported source link for either purchase.',
    actionLabel: 'Check attribution',
    actionHref: '/app/orders?source=unlinked',
    dedupeKey: UNLINKED_ATTENTION_KEY,
    productId: mm.product.id,
  });

  return { heldDrafts: price.comparison.heldCount, nextStoryboardRevisionId: revision.id };
}
