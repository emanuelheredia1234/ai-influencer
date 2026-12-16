import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@/lib/errors';
import { listActivity, listAttention, listJobs, listReservations } from '@/server/core';
import { getCampaign, listRenders } from '@/server/creative';
import { getCurrentOfferVersion, getOfferVersion, setCheckoutPrice } from '@/server/evidence';
import { getPreviewRun, listPreviewRuns, PREVIEW_STEPS, startCampaignPreview } from '@/server/operations';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { drainWorkspace, jobTypes, runPreview, setupPlanner } from './helpers';

describe('operations: build campaign preview (S1–S6, W1, release 01)', () => {
  useTestDb({ postgres: true });

  it('runs research, plan, creative, distribution and measurement as queued steps and drafts two creatives', async () => {
    const m = await setupPlanner();
    const run = await runPreview(m.ctx, m.clock, {
      productId: m.product.id,
      offerVersionId: m.offer.id,
      presenterChoice: 'template:organizer',
      primaryOutcome: 'sales',
      budgetCapMinor: 3000,
    });
    expect(run.status).toBe('ready');
    expect(run.steps.map((s) => [s.key, s.state])).toEqual(PREVIEW_STEPS.map((s) => [s.key, 'done']));
    expect(run.campaignId).not.toBeNull();
    expect(run.campaignCode).toBe('C1');

    // The plan has a cost ceiling, a reason and a stop date (W1), inside the campaign limit.
    expect(run.plan).toMatchObject({ costCeilingMinor: 3000, stopDate: '2027-01-07', currency: 'USD', modelText: true });
    expect(run.plan!.reason.length).toBeGreaterThan(10);
    expect(run.plan!.priorities[0]!.estimatedCostMinor).toBe(0);
    const campaign = (await getCampaign(m.ctx, run.campaignId!))!;
    expect(campaign.plan).toMatchObject({ costCeilingMinor: 3000, stopDate: '2027-01-07' });
    expect(campaign.creatives.map((c) => c.angle).sort()).toEqual(['product_tour', 'worked_example']);
    for (const c of campaign.creatives) expect(c.currentRevision?.status).toBe('draft');

    // The coordinator waited on separate jobs: offer extraction ran before, drafts ran as creative.draft.
    const types = await jobTypes(m.ctx);
    expect(types.filter((t) => t === 'creative.draft')).toHaveLength(2);
    expect(types.filter((t) => t === 'campaign.build_preview').length).toBeGreaterThanOrEqual(2);

    // The distribution plan is export-first; the measurement plan knows the owned checkout.
    const distribution = run.steps.find((s) => s.key === 'distribution')!;
    expect(distribution.output).toMatchObject({ mode: 'export_first', firstReleaseNeedsOwner: true });
    const measurement = run.steps.find((s) => s.key === 'measurement')!;
    expect(measurement.output).toMatchObject({ accessLevel: 'owned_checkout', route: { measure: 'Paid order and successful delivery' } });

    // The owner's queue gets one REVIEW row with one action.
    const item = (await listAttention(m.ctx)).find((a) => a.code === 'preview_ready');
    expect(item).toMatchObject({ kind: 'review', actionLabel: 'Open preview', actionHref: `/app/preview/${run.id}` });
    // Every step is in the trail.
    const trail = await listActivity(m.ctx, { subject: { type: 'preview_run', id: run.id } });
    expect(trail.map((a) => a.action)).toEqual(expect.arrayContaining(['preview.started', 'preview.step_done', 'preview.ready']));
  });

  it('starts no publication, no price change and no render (S4)', async () => {
    const m = await setupPlanner();
    const before = (await getOfferVersion(m.ctx, m.offer.id))!;
    const run = await runPreview(m.ctx, m.clock, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    expect(run.status).toBe('ready');
    const types = await jobTypes(m.ctx);
    for (const forbidden of ['render.run', 'export.build', 'publication.release', 'publication.poll', 'publication.reconcile', 'quality.check']) {
      expect(types).not.toContain(forbidden);
    }
    const campaign = (await getCampaign(m.ctx, run.campaignId!))!;
    for (const c of campaign.creatives) expect(await listRenders(m.ctx, { creativeId: c.id })).toEqual([]);
    expect(await listReservations(m.ctx)).toEqual([]);
    const after = (await getOfferVersion(m.ctx, m.offer.id))!;
    expect({ price: after.priceMinor, currency: after.currency, status: after.status }).toEqual({ price: before.priceMinor, currency: before.currency, status: before.status });
    expect((await getCurrentOfferVersion(m.ctx, m.product.id))!.id).toBe(m.offer.id);
    expect(campaign.status).toBe('preview');
  });

  it('held steps say why: price mismatch, missing rights, no budget', async () => {
    const m = await setupPlanner({ rights: false, budget: false });
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    const run = await runPreview(m.ctx, m.clock, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' });
    expect(run.status).toBe('ready');
    const step = (key: string) => run.steps.find((s) => s.key === key)!;

    expect(step('research').state).toBe('held');
    expect(step('research').reasons).toEqual([
      expect.objectContaining({ code: 'price_mismatch', blocking: false, href: `/app/products/${m.product.id}?tab=conflicts` }),
    ]);
    expect(step('research').reasons[0]!.message).toContain('$12');
    expect(step('research').reasons[0]!.message).toContain('$15');

    expect(step('plan').state).toBe('held');
    expect(step('plan').reasons.map((r) => r.code)).toEqual(['no_budget']);
    expect(step('plan').reasons[0]!.message).toMatch(/No budget is approved/);

    expect(step('creative').state).toBe('held');
    expect(step('creative').reasons.map((r) => r.code)).toContain('missing_rights');

    expect(step('distribution').state).toBe('held');
    expect(step('distribution').reasons.map((r) => r.code)).toEqual(['price_mismatch']);

    // The drafts exist anyway (preview only) and none states the price.
    const campaign = (await getCampaign(m.ctx, run.campaignId!))!;
    for (const c of campaign.creatives) expect(c.currentRevision!.storyboard.some((s) => s.showsPrice)).toBe(false);

    const item = (await listAttention(m.ctx)).find((a) => a.code === 'preview_held')!;
    expect(item.kind).toBe('held');
    expect(item.body).toMatch(/On hold: Price mismatch/);
  });

  it('refuses a presenter choice that is not a template, a proposal or a revision', async () => {
    const m = await setupPlanner();
    const run = await startCampaignPreview(m.ctx, { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'not-a-presenter' as string, primaryOutcome: 'sales' }).catch(
      (e: Error) => e,
    );
    expect(run).toBeInstanceOf(Error);
    expect((run as Error).message).toBe('Choose a presenter.');
  });

  it('only editors and owners start a preview; viewers can read it', async () => {
    const m = await setupPlanner();
    const input = { productId: m.product.id, offerVersionId: m.offer.id, presenterChoice: 'template:organizer', primaryOutcome: 'sales' as const };
    await expect(startCampaignPreview(asRole(m.ctx, 'viewer'), input)).rejects.toThrow(ForbiddenError);
    const run = await startCampaignPreview(asRole(m.ctx, 'editor'), input);
    expect((await getPreviewRun(asRole(m.ctx, 'viewer'), run.id))!.status).toBe('queued');
    expect((await listPreviewRuns(m.ctx)).map((r) => r.id)).toEqual([run.id]);
    await drainWorkspace(m.ctx, m.clock);
    expect((await getPreviewRun(m.ctx, run.id))!.status).toBe('ready');
    // A stale tick (the first one) is never run twice.
    const ticks = await listJobs(m.ctx, { type: 'campaign.build_preview' });
    expect(ticks.every((t) => t.status === 'succeeded')).toBe(true);
  });
});
