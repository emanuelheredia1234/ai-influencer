import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { experiments, links, offerVersions } from '@/db/schema';
import { newSecretToken } from '@/lib/ids';
import {
  addLandingPageVersion,
  approveLandingPageVersion,
  attributeOrder,
  classifyRequest,
  createExperiment,
  createLink,
  establishSession,
  funnelCounts,
  getAttribution,
  loadPublicLanding,
  resolveSessionRef,
  startExperiment,
} from '@/server/traffic';
import { useTestDb as withTestDatabase } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { IPHONE_UA, content, headers, insertOrder, setupWorkspace, visit, type Fixture } from './helpers';

withTestDatabase({ postgres: true });

async function variant(f: Fixture, label = 'B') {
  const v = await addLandingPageVersion(f.ctx, f.page.id, { label, content: content({ headline: `Variant ${label}` }) });
  await approveLandingPageVersion(f.ctx, v.id);
  return v;
}

async function draftTest(f: Fixture, variantVersionId: string, name = 'Order test') {
  return createExperiment(f.ctx, {
    landingPageId: f.page.id,
    name,
    variantVersionId,
    baselineRate: 0.04,
    minDetectableEffect: 0.02,
    maxDurationDays: 14,
  });
}

describe('review: experiment assignment on a first visit', () => {
  it('the arm stored for the session is the version the visitor was actually shown', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const v = await variant(f);
    const exp = await draftTest(f, v.id);
    await startExperiment(f.ctx, exp.id);

    // Exactly what /p/[slug] and /api/t do on a first visit: the page renders with a fresh
    // server-generated visitor id that is never handed to the browser, then the beacon opens the
    // session with no visitor cookie.
    const mismatches: string[] = [];
    for (let i = 0; i < 24; i++) {
      const rendered = await loadPublicLanding(f.page.slug, { visitorId: newSecretToken(), consent: 'unset' });
      const s = await establishSession({
        slug: f.page.slug,
        versionId: rendered!.version!.id,
        clickRef: null,
        consent: 'unset',
        sessionToken: null,
        visitorId: null,
        userAgent: IPHONE_UA,
        now: clock.now(),
      });
      const resolved = await resolveSessionRef(s!.sessionRef);
      // Second page view with the cookie the beacon set.
      const second = await loadPublicLanding(f.page.slug, { visitorId: s!.visitorId, consent: 'unset' });
      if (resolved!.variantVersionId !== rendered!.version!.id || second!.version!.id !== rendered!.version!.id) {
        mismatches.push(`rendered ${rendered!.version!.label}, stored ${resolved!.variantVersionId}, next view ${second!.version!.label}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe('review: page price and checkout follow the offer state', () => {
  it('a page whose offer version is no longer approved offers neither a price nor checkout', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    await f.ctx.db((tx) =>
      tx
        .update(offerVersions)
        .set({ status: 'superseded' })
        .where(and(eq(offerVersions.id, f.offerId), eq(offerVersions.workspaceId, f.ctx.workspaceId))),
    );
    const landing = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    // Commerce refuses checkout for an offer that is not approved; the page must not offer it.
    expect(landing?.checkoutEnabled).toBe(false);
    expect(landing?.price).toBeNull();
  });
});

describe('review: consent in an opt-in workspace', () => {
  it('a visitor who has not opted in is not counted as a measured session', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock, { consentMode: 'opt_in' });
    await visit({ slug: f.page.slug, versionId: f.version.id }, clock.now(), { consent: 'unset' });
    const counts = await funnelCounts(f.ctx, {});
    expect(counts.sessions).toBe(0);
  });
});

describe('review: attribution only for orders of the workspace', () => {
  it('refuses an order id that is not an order of this workspace, and the owning workspace can still credit it', async () => {
    const clock = fixedClock();
    const a = await setupWorkspace(clock, {}, 'A');
    const b = await setupWorkspace(clock, {}, 'B');
    const orderOfB = await insertOrder(b.ctx, { productId: b.productId, offerId: b.offerId, paidAt: clock.now() });
    // A (by mistake or a forged id) attributes B's order.
    await attributeOrder(a.ctx, { orderId: orderOfB, sessionRef: null, paidAt: clock.now() }).catch(() => undefined);
    const own = await attributeOrder(b.ctx, { orderId: orderOfB, sessionRef: null, paidAt: clock.now() });
    expect(own.workspaceId).toBe(b.ctx.workspaceId);
    expect((await getAttribution(b.ctx, orderOfB))?.orderId).toBe(orderOfB);
  });
});

describe('review: concurrency', () => {
  it('two tests started at the same moment on one page: at most one runs', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const v1 = await variant(f, 'B');
    const v2 = await variant(f, 'C');
    const e1 = await draftTest(f, v1.id, 'one');
    const e2 = await draftTest(f, v2.id, 'two');
    await Promise.allSettled([startExperiment(f.ctx, e1.id), startExperiment(f.ctx, e2.id)]);
    const running = await f.ctx.db((tx) =>
      tx
        .select({ id: experiments.id })
        .from(experiments)
        .where(and(eq(experiments.workspaceId, f.ctx.workspaceId), eq(experiments.status, 'running'))),
    );
    expect(running.length).toBeLessThanOrEqual(1);
  });

  it('links created at the same moment get distinct trace codes', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    await Promise.all(
      ['P1', 'P2', 'P3', 'P4'].map((placementCode) =>
        createLink(f.ctx, { campaignId: f.campaignId, creativeId: f.creativeId, placementCode, destination: { kind: 'landing_page', landingPageId: f.page.id } }),
      ),
    );
    const rows = await f.ctx.db((tx) => tx.select({ code: links.code }).from(links).where(eq(links.workspaceId, f.ctx.workspaceId)));
    expect(new Set(rows.map((r) => r.code)).size).toBe(rows.length);
  });
});

describe('review: classification of ordinary phones', () => {
  it('a Cubot Android phone running Chrome is a human', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Mobile Safari/537.36';
    expect(classifyRequest({ method: 'GET', header: headers({ 'user-agent': ua }) }).classification).toBe('human');
  });
});
