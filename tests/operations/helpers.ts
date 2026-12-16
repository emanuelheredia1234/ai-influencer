import { approveBudget, listJobs, runPendingJobs, type Ctx } from '@/server/core';
import { registerCreativeJobs } from '@/server/creative/jobs';
import { registerCreativeSimulators } from '@/server/creative/simulators';
import { approveOfferVersion, decideClaim, getCurrentOfferVersion, grantRights, listClaims } from '@/server/evidence';
import { registerOperationsJobs } from '@/server/operations/jobs';
import { registerOperationsSimulators } from '@/server/operations/simulators';
import { getPreviewRun, startCampaignPreview } from '@/server/operations';
import { importPlanner, setupEvidence } from '../evidence/helpers';

export const OWNER_GRANT = { grantor: 'Owner', source: 'Owner confirmation in setup', allowedUse: 'Public sample in promotion' };

/**
 * Monday Map with its planner imported. Options decide what the owner has already done:
 * decided the claims, granted page 4 as a public sample, approved the offer, approved the
 * month's budget.
 */
export async function setupPlanner(opts: { claims?: boolean; rights?: boolean; approveOffer?: boolean; budget?: boolean; isDemo?: boolean } = {}) {
  registerCreativeJobs();
  registerCreativeSimulators();
  registerOperationsJobs();
  registerOperationsSimulators();
  const s = await setupEvidence({ isDemo: opts.isDemo });
  const { product } = await importPlanner(s.ctx, s.drain);
  if (opts.claims !== false) {
    const claims = await listClaims(s.ctx, product.id);
    const byText = (t: string) => claims.find((c) => c.statement === t);
    for (const text of ['A six-page printable planner.', 'Plan meals and errands together.']) {
      const c = byText(text);
      if (c) await decideClaim(s.ctx, c.id, { action: 'approve' });
    }
    const outcome = byText('Save five hours every week.');
    if (outcome) await decideClaim(s.ctx, outcome.id, { action: 'reject' });
  }
  if (opts.rights !== false) await grantRights(s.ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
  let offer = (await getCurrentOfferVersion(s.ctx, product.id))!;
  if (opts.approveOffer !== false) offer = await approveOfferVersion(s.ctx, offer.id);
  if (opts.budget !== false) await approveBudget(s.ctx, { period: '2026-12', capMinor: 9900, fixedMinor: 3000 });
  return { ...s, product, offer };
}

/** Run the workspace's due jobs on the test clock until the queue is quiet. */
export async function drainWorkspace(ctx: Ctx, clock: { now: () => Date }): Promise<number> {
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const ran = await runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, max: 500 });
    total += ran;
    if (ran === 0) break;
  }
  return total;
}

export async function runPreview(ctx: Ctx, clock: { now: () => Date }, input: Parameters<typeof startCampaignPreview>[1]) {
  const run = await startCampaignPreview(ctx, input);
  await drainWorkspace(ctx, clock);
  return (await getPreviewRun(ctx, run.id))!;
}

export async function jobTypes(ctx: Ctx): Promise<string[]> {
  return (await listJobs(ctx, { limit: 200 })).map((j) => j.type);
}
