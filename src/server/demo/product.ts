/**
 * Monday Map, the sample product (REQUIREMENTS S3, E1–E5, P2, P3): the six-page planner from the
 * media library is imported like an upload, the offer is extracted with page references by the
 * evidence domain's simulator, the claim register of E5 is decided, page 4 becomes the permitted
 * public sample, the $12 offer is approved, and the two presenters (Nora, approved, and Eli) are
 * created. Everything goes through the owning domains' exported functions.
 */
import { createPresenter, approvePresenterVersion, type PresenterVersion } from '@/server/creative';
import {
  approveOfferVersion,
  createProduct,
  decideClaim,
  getCurrentOfferVersion,
  getProduct,
  grantRights,
  importFileSource,
  listClaims,
  listDeliverableFiles,
  listSampleAssets,
  setProductDeliverable,
  type OfferVersion,
  type Product,
} from '@/server/evidence';
import { buildSamplePlannerPdf } from '@/server/media';
import type { Seed } from './context';

export interface MondayMap {
  product: Product;
  offer: OfferVersion;
  /** Public sample image of page 4. */
  sampleAssetId: string;
  /** Nora (character revision 01, approved) and Eli (draft); absent when not requested. */
  nora: { presenterId: string; version: PresenterVersion } | null;
  eli: { presenterId: string; version: PresenterVersion } | null;
}

const OWNER_GRANT = {
  grantor: 'Monday Map seller (sample)',
  source: 'Owner confirmation during setup (sample data)',
  allowedUse: 'Page 4 may appear in public renders and on the landing page.',
};

/** The E5 claim register: what the owner decided for each proposed statement. */
const CLAIM_DECISIONS: Record<string, { action: 'approve' | 'reject'; rewriteText?: string; note: string }> = {
  'A six-page printable planner.': { action: 'approve', note: 'Confirmed PDF page count, edition 2.' },
  'Plan meals and errands together.': { action: 'approve', note: 'Page 4 shows both columns; the owner permits previews.' },
  'Save five hours every week.': { action: 'reject', note: 'No customer or study evidence. Show the layout instead.' },
  'I use this every Sunday.': {
    action: 'approve',
    rewriteText: 'Watch a Sunday session fill the week.',
    note: 'A fictional presenter has no personal history: rewritten as a demonstration.',
  },
};

export async function seedMondayMap(seed: Seed, opts: { presenters?: boolean } = {}): Promise<MondayMap> {
  const { ctx } = seed;
  const product = await createProduct(ctx, {
    name: 'Monday Map',
    mode: 'promotion',
    kind: 'document',
    ownerLabel: 'Monday Map seller (sample)',
    ownerNote: 'Sample product of the demo workspace.',
  });
  const bytes = await buildSamplePlannerPdf();
  const imported = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes });
  // Parse the file and extract the offer (simulated model, page references kept).
  await seed.drain();

  const claims = await listClaims(ctx, product.id);
  for (const claim of claims) {
    const decision = CLAIM_DECISIONS[claim.statement];
    if (!decision || claim.reviewStatus !== 'proposed') continue;
    await decideClaim(ctx, claim.id, { action: decision.action, note: decision.note, ...(decision.rewriteText ? { rewriteText: decision.rewriteText } : {}) });
  }

  await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
  const offer = await getCurrentOfferVersion(ctx, product.id);
  if (!offer) throw new Error('Demo seed: the Monday Map offer was not extracted.');
  const approved = await approveOfferVersion(ctx, offer.id);
  const sample = (await listSampleAssets(ctx, product.id)).find((a) => a.page === 4);
  if (!sample) throw new Error('Demo seed: the page 4 sample was not rendered.');

  // The paid file buyers receive is the uploaded PDF itself (private, never public).
  const file = (await listDeliverableFiles(ctx, product.id)).find((f) => f.sourceVersionId === imported.version.id);
  if (!file) throw new Error('Demo seed: the uploaded Monday Map file was not stored.');
  await setProductDeliverable(ctx, product.id, file.assetId);

  let nora: MondayMap['nora'] = null;
  let eli: MondayMap['eli'] = null;
  if (opts.presenters !== false) {
    const organizer = await createPresenter(ctx, { template: 'organizer' });
    const approvedNora = await approvePresenterVersion(ctx, organizer.version.id, 'Character revision 01 approved for the Monday Map pilot (sample).');
    nora = { presenterId: organizer.presenter.id, version: approvedNora };
    const explainer = await createPresenter(ctx, { template: 'explainer' });
    eli = { presenterId: explainer.presenter.id, version: explainer.version };
  }

  return {
    product: (await getProduct(ctx, product.id)) ?? product,
    offer: approved,
    sampleAssetId: sample.asset.id,
    nora,
    eli,
  };
}
