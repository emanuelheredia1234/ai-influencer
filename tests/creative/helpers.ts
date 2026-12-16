import type { WorkspaceSettings } from '@/db/types';
import { approveBudget, runPendingJobs, type Ctx } from '@/server/core';
import {
  approvePresenterVersion,
  createCampaign,
  createPresenter,
  getCampaign,
  setVideoRendererOverride,
} from '@/server/creative';
import { registerCreativeJobs } from '@/server/creative/jobs';
import { registerCreativeSimulators } from '@/server/creative/simulators';
import { approveOfferVersion, decideClaim, getCurrentOfferVersion, grantRights, listClaims, listSampleAssets } from '@/server/evidence';
import { getVideoRenderer, type VideoRenderer } from '@/server/providers/video';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { importPlanner, setupEvidence } from '../evidence/helpers';

export const OWNER_GRANT = { grantor: 'Owner', source: 'Owner confirmation in setup', allowedUse: 'Public sample in promotion' };

/** The simulator renderer: fast, no FFmpeg. Its clips say `simulated: true`. */
export async function useSimulatorRenderer(): Promise<VideoRenderer> {
  const sim = await getVideoRenderer({ forceSimulator: true });
  setVideoRendererOverride(sim);
  return sim;
}

/**
 * Monday Map, ready for creative work: planner imported, claims decided, page 4 permitted as a
 * public sample, offer approved, Nora approved, the month's budget approved, campaign C1 with a
 * product tour (A01) and a worked example (B01).
 */
export async function setupMondayMap(
  opts: { isDemo?: boolean; capMinor?: number; fixedMinor?: number; settings?: Partial<WorkspaceSettings>; name?: string } = {},
) {
  registerCreativeJobs();
  registerCreativeSimulators();
  const s = await setupEvidence({ isDemo: opts.isDemo, name: opts.name, settings: opts.settings });
  const { product } = await importPlanner(s.ctx, s.drain);
  const claims = await listClaims(s.ctx, product.id);
  const byText = (t: string) => claims.find((c) => c.statement === t)!;
  await decideClaim(s.ctx, byText('A six-page printable planner.').id, { action: 'approve' });
  await decideClaim(s.ctx, byText('Plan meals and errands together.').id, { action: 'approve' });
  await decideClaim(s.ctx, byText('I use this every Sunday.').id, { action: 'approve', rewriteText: 'Watch a Sunday session fill the week.' });
  await decideClaim(s.ctx, byText('Save five hours every week.').id, { action: 'reject' });
  const { grant } = await grantRights(s.ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
  const offer = (await getCurrentOfferVersion(s.ctx, product.id))!;
  await approveOfferVersion(s.ctx, offer.id);
  const sample = (await listSampleAssets(s.ctx, product.id)).find((a) => a.page === 4)!;

  await approveBudget(s.ctx, { period: '2026-12', capMinor: opts.capMinor ?? 9900, fixedMinor: opts.fixedMinor ?? 3000 });

  const nora = await createPresenter(s.ctx, { template: 'organizer' });
  await approvePresenterVersion(s.ctx, nora.version.id);
  const campaign = await createCampaign(s.ctx, {
    productId: product.id,
    offerVersionId: offer.id,
    presenterVersionId: nora.version.id,
    primaryOutcome: 'sales',
    starterCreatives: true,
  });
  const detail = (await getCampaign(s.ctx, campaign.id))!;
  const tour = detail.creatives.find((c) => c.angle === 'product_tour')!;
  const worked = detail.creatives.find((c) => c.angle === 'worked_example')!;
  return { ...s, product, offer, grant, sample, nora, campaign, tour, worked, claims, byText };
}

export type MondayMap = Awaited<ReturnType<typeof setupMondayMap>>;

/** Drain every due job of the workspace on the test clock. */
export function drainAll(ctx: Ctx, clock: { now: () => Date }) {
  return runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, max: 200 });
}

export { createTestWorkspace, fixedClock };
