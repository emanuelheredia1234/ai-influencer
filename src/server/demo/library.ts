/**
 * The example library of REQUIREMENTS L2, as sample products next to Monday Map, each with the
 * measurement limit the blueprint states. These are proposed uses: no live account, store or
 * page was accessed. Their sources are short sample texts (the demo never fetches the web).
 *
 * - CoreFit30: imported product page; an outside seller's checkout, so the studio sees clicks
 *   only until a purchase feed is connected. Campaign outcome: traffic.
 * - PaintPro Estimator: software demo with Eli; the trial task is counted independently of the
 *   first subscription payment. Campaign outcome: subscriptions.
 * - VentureForge: Eli may be reused only after this offer is approved; the new product page
 *   needs a fresh feature check. The pairing waits for the owner.
 */
import { createCampaign, decideAssignment, saveAssignment } from '@/server/creative';
import { createProduct, getCurrentOfferVersion, importTextSource } from '@/server/evidence';
import { TIMELINE } from './constants';
import type { Seed } from './context';
import type { MondayMap } from './product';

const NO_LIVE_ACCESS = 'Sample data: a proposed use. No live account, store or page was accessed.';

const LIBRARY = [
  {
    name: 'CoreFit30',
    kind: 'affiliate' as const,
    relationship: 'affiliate' as const,
    limit: 'Clicks only until a purchase feed is connected: the checkout belongs to the seller.',
    text: [
      'CoreFit30',
      'A 30-day core workout program with one short routine a day.',
      'Track one ten-minute core routine a day for 30 days.',
      'What is included: 30 follow-along routines, a printable progress tracker, a warm-up guide.',
      'Price: $29.',
      'Sold and delivered by the seller on its own checkout. The studio receives clicks only until the seller connects a purchase feed.',
    ],
    sourceLabel: 'CoreFit30 product page (imported text, sample)',
  },
  {
    name: 'PaintPro Estimator',
    kind: 'software' as const,
    relationship: 'seller_owned' as const,
    limit: 'Trial task counted independently of the first subscription payment.',
    text: [
      'PaintPro Estimator',
      'Estimating software for painting contractors.',
      'Create a room-by-room paint estimate in minutes from wall measurements.',
      'What is included: a measurement worksheet, a materials calculator, a printable quote.',
      'Price: $19 per month after a 14-day trial.',
      'Measured from an authorized demo project with sample data: the trial task (first estimate saved) is counted apart from the first subscription payment.',
    ],
    sourceLabel: 'PaintPro Estimator feature page (sample text)',
  },
  {
    name: 'VentureForge',
    kind: 'software' as const,
    relationship: 'seller_owned' as const,
    limit: 'Reuse Eli only after this offer is approved; the new product page needs a fresh feature check.',
    text: [
      'VentureForge',
      'Planning software for first-time founders.',
      'Build a one-page launch plan with costs, milestones and a first customer list.',
      'What is included: a launch plan template, a cost sheet, a milestone tracker.',
      'Price: $39 per month.',
      'New product page: every feature claim needs a fresh check before a presenter is reused.',
    ],
    sourceLabel: 'VentureForge product page (new, sample text)',
  },
];

export async function seedLibrary(seed: Seed, mm: MondayMap): Promise<void> {
  const { ctx } = seed;
  await seed.moveTo(new Date(TIMELINE.refundAt.getTime() + 60 * 60_000));
  for (const item of LIBRARY) {
    const product = await createProduct(ctx, {
      name: item.name,
      mode: 'promotion',
      kind: item.kind,
      commercialRelationship: item.relationship,
      ownerLabel: 'Sample owner',
      ownerNote: `${item.limit} ${NO_LIVE_ACCESS}`,
    });
    await importTextSource(ctx, product.id, { label: item.sourceLabel, role: 'page', text: `${item.text.join('\n\n')}\n\n${NO_LIVE_ACCESS}` });
    await seed.drain();
    const offer = await getCurrentOfferVersion(ctx, product.id);

    if (item.name === 'CoreFit30' && offer && mm.nora) {
      await createCampaign(ctx, {
        productId: product.id,
        offerVersionId: offer.id,
        presenterVersionId: mm.nora.version.id,
        primaryOutcome: 'traffic',
        name: 'CoreFit30 traffic test (clicks only until a purchase feed is connected)',
      });
    }
    if (item.name === 'PaintPro Estimator' && mm.eli) {
      const pairing = await saveAssignment(ctx, {
        presenterId: mm.eli.presenterId,
        productId: product.id,
        audience: 'Painting contractors who estimate jobs by hand (hypothesis).',
        angle: 'Screen demonstration of one estimate in an authorized demo project with sample data.',
        allowedChannels: ['youtube', 'owned_web'],
      });
      await decideAssignment(ctx, pairing.id, 'approved');
      if (offer) {
        await createCampaign(ctx, {
          productId: product.id,
          offerVersionId: offer.id,
          presenterVersionId: mm.eli.version.id,
          primaryOutcome: 'subscriptions',
          name: 'PaintPro Estimator demo (trial task counted apart from the first payment)',
        });
      }
    }
    if (item.name === 'VentureForge' && mm.eli) {
      // Proposed only: the owner approves this offer and re-checks the new page first.
      await saveAssignment(ctx, {
        presenterId: mm.eli.presenterId,
        productId: product.id,
        audience: 'First-time founders planning a launch (hypothesis).',
        angle: 'Reuse Eli after the offer is approved; check every feature on the new page first.',
        allowedChannels: ['youtube'],
      });
    }
  }
}
