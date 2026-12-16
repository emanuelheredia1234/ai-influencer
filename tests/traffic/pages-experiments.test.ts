import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { activityLog, assets, experiments, offerVersions } from '@/db/schema';
import { newId, randomToken } from '@/lib/ids';
import { DAY, HOUR } from '@/lib/time';
import { listAttention, placeHold, runPendingJobs } from '@/server/core';
import { registerTrafficJobs } from '@/server/traffic/jobs';
import {
  addLandingPageVersion,
  approveLandingPageVersion,
  attributeOrder,
  createExperiment,
  createLandingPage,
  createLink,
  decideExperiment,
  evaluateExperiment,
  getLandingPage,
  loadPublicLanding,
  publishLandingPageVersion,
  recordBeaconEvents,
  rollbackExperiment,
  rollbackLandingPage,
  startExperiment,
} from '@/server/traffic';
import { useTestDb as withTestDatabase } from '../helpers/db';
import { asRole, fixedClock } from '../helpers/factories';
import { click, clickIdFrom, content, insertOrder, setupWorkspace, visit, type Fixture } from './helpers';

// Real Postgres when TEST_DATABASE_URL is set, embedded otherwise.
withTestDatabase({ postgres: true });
registerTrafficJobs();

async function addAsset(f: Fixture, publicOk: boolean): Promise<string> {
  const id = newId('asset');
  await f.ctx.db((tx) =>
    tx.insert(assets).values({
      id,
      workspaceId: f.ctx.workspaceId,
      productId: f.productId,
      kind: 'sample_page',
      label: publicOk ? 'Page 4 sample' : 'Full paid file page',
      storageKey: `${f.ctx.workspaceId}/sample/${id}`,
      mime: 'image/png',
      sha256: 'x',
      publicOk,
      createdBy: 'test',
    }),
  );
  return id;
}

async function variantB(f: Fixture) {
  const v = await addLandingPageVersion(f.ctx, f.page.id, { label: 'B', content: content({ headline: 'What needs to happen before Thursday dinner?', order: ['sample', 'headline', 'contents', 'cta', 'faq'] }) });
  await approveLandingPageVersion(f.ctx, v.id);
  return v;
}

describe('landing pages', () => {
  it('publishing a new version and rolling back restores the prior page (release 04 exit test)', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const before = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(before?.version?.content.headline).toBe('Plan meals and errands together');

    const v2 = await addLandingPageVersion(f.ctx, f.page.id, { content: content({ headline: 'A calmer week in one page' }) });
    expect(v2.versionNo).toBe(2);
    expect(v2.status).toBe('draft');
    await expect(publishLandingPageVersion(asRole(f.ctx, 'editor'), v2.id)).rejects.toMatchObject({ code: 'forbidden' });
    await publishLandingPageVersion(f.ctx, v2.id);
    expect((await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' }))?.version?.content.headline).toBe('A calmer week in one page');

    const rolled = await rollbackLandingPage(f.ctx, f.page.id);
    expect(rolled.currentVersionId).toBe(f.version.id);
    expect(rolled.previousVersionId).toBe(v2.id);
    expect((await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' }))?.version?.content.headline).toBe('Plan meals and errands together');

    const actions = await f.ctx.db((tx) =>
      tx.select({ action: activityLog.action }).from(activityLog).where(and(eq(activityLog.workspaceId, f.ctx.workspaceId), eq(activityLog.subjectId, f.page.id))),
    );
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['landing_page.created', 'landing_page.published', 'landing_page.rolled_back']));
    const detail = await getLandingPage(f.ctx, f.page.id);
    expect(detail?.versions).toHaveLength(2);
    expect(detail?.current?.id).toBe(f.version.id);
  });

  it('never shows a price while price copy is suppressed, and hides checkout', async () => {
    const f = await setupWorkspace(fixedClock());
    const live = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(live).toMatchObject({ state: 'live', price: { minor: 1200, currency: 'USD' }, checkoutEnabled: true, priceNote: null });
    await f.ctx.db((tx) => tx.update(offerVersions).set({ priceCopySuppressed: true }).where(eq(offerVersions.id, f.offerId)));
    const suppressed = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(suppressed).toMatchObject({ state: 'live', price: null, priceNote: 'Price being confirmed', checkoutEnabled: false });
  });

  it('only public samples may appear; held pages show the neutral notice', async () => {
    const f = await setupWorkspace(fixedClock());
    const privateAsset = await addAsset(f, false);
    await expect(addLandingPageVersion(f.ctx, f.page.id, { content: content({ sampleAssetIds: [privateAsset] }) })).rejects.toMatchObject({ code: 'asset_not_public' });
    const publicAsset = await addAsset(f, true);
    const v = await addLandingPageVersion(f.ctx, f.page.id, { content: content({ sampleAssetIds: [publicAsset] }) });
    await publishLandingPageVersion(f.ctx, v.id);
    expect((await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' }))?.sampleAssetIds).toEqual([publicAsset]);

    await placeHold(f.ctx, { subjectType: 'landing_page', subjectId: f.page.id, reasonCode: 'price_mismatch', reason: 'Checkout says $15.' });
    const held = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(held).toMatchObject({ state: 'updating', version: null, checkoutEnabled: false });
  });

  it('a page is visible only through its own slug', async () => {
    const clock = fixedClock();
    const a = await setupWorkspace(clock, {}, 'A');
    expect(await loadPublicLanding('no-such-page', { visitorId: null, consent: 'unset' })).toBeNull();
    const draft = await createLandingPage(a.ctx, { productId: a.productId, offerVersionId: a.offerId, content: content(), slug: `draft-${randomToken(6)}` });
    expect(await loadPublicLanding(draft.page.slug, { visitorId: null, consent: 'unset' })).toBeNull();
    const b = await setupWorkspace(clock, {}, 'B');
    await expect(addLandingPageVersion(b.ctx, a.page.id, { content: content() })).rejects.toMatchObject({ code: 'not_found' });
    await expect(rollbackLandingPage(b.ctx, a.page.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('page tests', () => {
  it('refuses to start without a complete stopping rule', async () => {
    const f = await setupWorkspace(fixedClock());
    const b = await variantB(f);
    await expect(
      createExperiment(f.ctx, { landingPageId: f.page.id, name: 'Sample first', variantVersionId: b.id, baselineRate: 0, minDetectableEffect: 0.02, maxDurationDays: 14 }),
    ).rejects.toMatchObject({ code: 'invalid' });
    const exp = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'Sample first',
      variantVersionId: b.id,
      baselineRate: 0.04,
      minDetectableEffect: 0.02,
      maxDurationDays: 14,
    });
    expect(exp.sampleSizePerArm).toBeGreaterThan(1800);
    expect(exp.controlVersionId).toBe(f.version.id);
    await f.ctx.db((tx) => tx.update(experiments).set({ sampleSizePerArm: 0 }).where(eq(experiments.id, exp.id)));
    await expect(startExperiment(f.ctx, exp.id)).rejects.toMatchObject({ code: 'not_approved', message: /sample size/ });
    await expect(startExperiment(asRole(f.ctx, 'editor'), exp.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('assigns visitors stably, logs exposure only for the arm they saw, and keeps the original when inconclusive', async () => {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const f = await setupWorkspace(clock);
    const b = await variantB(f);
    const exp = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'Sample first',
      variantVersionId: b.id,
      baselineRate: 0.04,
      minDetectableEffect: 0.02,
      sampleSizePerArm: 20,
      maxDurationDays: 7,
      purchaseWindowDays: 7,
    });
    await startExperiment(f.ctx, exp.id);
    await expect(publishLandingPageVersion(f.ctx, b.id)).rejects.toMatchObject({ code: 'conflict' });
    const link = await createLink(f.ctx, { campaignId: f.campaignId, creativeId: f.creativeId, placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });

    const seen = { control: 0, variant: 0 };
    for (let i = 0; i < 40; i++) {
      const visitorId = randomToken(32);
      const shown = await loadPublicLanding(f.page.slug, { visitorId, consent: 'unset' });
      const again = await loadPublicLanding(f.page.slug, { visitorId, consent: 'unset' });
      expect(again?.version?.id).toBe(shown?.version?.id);
      expect(shown?.experiment?.arm).toBeDefined();
      const arm = shown!.experiment!.arm;
      seen[arm]++;
      const r = await click(link.slug, clock.now());
      if (r.kind !== 'redirect') throw new Error('expected redirect');
      const s = await visit({ slug: f.page.slug, versionId: shown!.version!.id }, clock.now(), { clickRef: clickIdFrom(r.location), visitorId });
      expect(s.experiment?.arm).toBe(arm);
      const logged = await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'exposure', clientEventId: `exp-${i}-xxxx` }] });
      expect(logged.accepted).toBe(1);
      // One paid order in each arm.
      if ((arm === 'control' && seen.control === 1) || (arm === 'variant' && seen.variant === 1)) {
        const order = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
        await attributeOrder(f.ctx, { orderId: order, sessionRef: s.sessionRef, paidAt: clock.now() });
      }
    }
    expect(seen.control).toBeGreaterThan(5);
    expect(seen.variant).toBeGreaterThan(5);
    // A visitor who declined is not in the test and sees the original.
    const declined = await loadPublicLanding(f.page.slug, { visitorId: randomToken(32), consent: 'declined' });
    expect(declined?.experiment).toBeNull();
    expect(declined?.version?.id).toBe(f.version.id);

    // Duration reached → stop assigning, wait through the purchase window.
    clock.advance(8 * DAY);
    const step1 = await evaluateExperiment(f.ctx, exp.id);
    expect(step1.experiment.status).toBe('waiting_window');
    expect((await loadPublicLanding(f.page.slug, { visitorId: randomToken(32), consent: 'unset' }))?.experiment).toBeNull();
    clock.advance(DAY);
    expect((await evaluateExperiment(f.ctx, exp.id)).experiment.status).toBe('waiting_window');
    clock.advance(7 * DAY);
    const done = await evaluateExperiment(f.ctx, exp.id);
    expect(done.experiment).toMatchObject({ status: 'decided', decision: 'inconclusive', decidedBy: 'system', rollbackVersionId: f.version.id });
    expect(done.experiment.result?.control.orders).toBe(1);
    expect(done.experiment.result?.variant.orders).toBe(1);
    expect(done.experiment.result!.ci95[0]).toBeLessThan(0);
    expect(done.experiment.result!.ci95[1]).toBeGreaterThan(0);
    expect((await getLandingPage(f.ctx, f.page.id))?.page.currentVersionId).toBe(f.version.id);
  });

  it('the owner can ship a winning variant and roll it back; the job evaluates on schedule', async () => {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const f = await setupWorkspace(clock);
    const b = await variantB(f);
    const exp = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'Worked example first',
      variantVersionId: b.id,
      baselineRate: 0.05,
      minDetectableEffect: 0.05,
      sampleSizePerArm: 10,
      maxDurationDays: 3,
      purchaseWindowDays: 1,
    });
    await startExperiment(f.ctx, exp.id);
    // Rig a clear result: write the result-ready state the way evaluate would leave it.
    await f.ctx.db((tx) =>
      tx
        .update(experiments)
        .set({ status: 'ready_to_decide', rollbackVersionId: f.version.id })
        .where(eq(experiments.id, exp.id)),
    );
    await expect(decideExperiment(asRole(f.ctx, 'editor'), exp.id, 'ship_variant')).rejects.toMatchObject({ code: 'forbidden' });
    const shipped = await decideExperiment(f.ctx, exp.id, 'ship_variant', 'Ship it.');
    expect(shipped).toMatchObject({ status: 'decided', decision: 'ship_variant', rollbackVersionId: f.version.id });
    expect((await getLandingPage(f.ctx, f.page.id))?.page.currentVersionId).toBe(b.id);
    const rolled = await rollbackExperiment(f.ctx, exp.id);
    expect(rolled.status).toBe('rolled_back');
    expect((await getLandingPage(f.ctx, f.page.id))?.page.currentVersionId).toBe(f.version.id);

    // Scheduled evaluation through the job queue.
    const exp2 = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'Second test',
      variantVersionId: b.id,
      baselineRate: 0.05,
      minDetectableEffect: 0.05,
      sampleSizePerArm: 10,
      maxDurationDays: 1,
      purchaseWindowDays: 1,
    });
    await startExperiment(f.ctx, exp2.id);
    clock.advance(2 * DAY);
    await runPendingJobs({ now: clock.now, workspaceId: f.ctx.workspaceId, types: ['experiment.evaluate'] });
    clock.advance(2 * DAY);
    await runPendingJobs({ now: clock.now, workspaceId: f.ctx.workspaceId, types: ['experiment.evaluate'] });
    const [after] = await f.ctx.db((tx) => tx.select().from(experiments).where(eq(experiments.id, exp2.id)));
    expect(after!.status).toBe('decided');
    expect(after!.decision).toBe('inconclusive');
  });

  it('pauses on tracking loss', async () => {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const f = await setupWorkspace(clock);
    const b = await variantB(f);
    const exp = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'Headline test',
      variantVersionId: b.id,
      baselineRate: 0.05,
      minDetectableEffect: 0.05,
      sampleSizePerArm: 1000,
      maxDurationDays: 14,
      trackingLossMinutes: 60,
    });
    await startExperiment(f.ctx, exp.id);
    const link = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    clock.advance(2 * HOUR);
    await click(link.slug, clock.now());
    clock.advance(20 * 60_000);
    const outcome = await evaluateExperiment(f.ctx, exp.id);
    expect(outcome.experiment.status).toBe('paused');
    expect(outcome.experiment.pauseReason).toMatch(/Tracking loss/);
    const attention = await listAttention(f.ctx, {});
    expect(attention.some((a) => a.code === 'tracking_loss')).toBe(true);
    // Paused tests serve the original.
    expect((await loadPublicLanding(f.page.slug, { visitorId: randomToken(32), consent: 'unset' }))?.experiment).toBeNull();
  });
});
