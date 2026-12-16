import { describe, expect, it } from 'vitest';
import { newId, newSecretToken, randomToken } from '@/lib/ids';
import { ConflictError, NotFoundError } from '@/lib/errors';
import {
  addLandingPageVersion,
  approveLandingPageVersion,
  attributeOrder,
  classifyRequest,
  createExperiment,
  createLandingPage,
  establishSession,
  funnelCounts,
  loadPublicLanding,
  newVisitorIdFor,
  publishLandingPageVersion,
  resolveSessionRef,
  startExperiment,
} from '@/server/traffic';
import { useTestDb as withTestDatabase } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { createTestOfferVersion } from '../helpers/records';
import { IPHONE_UA, content, headers, setupWorkspace, visit } from './helpers';

withTestDatabase({ postgres: true });

describe('fixes: stable arm on a first visit (TR-1)', () => {
  it('a first visit keeps the arm it was shown, and the visitor id hashes to that arm', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const v = await addLandingPageVersion(f.ctx, f.page.id, { label: 'B', content: content({ headline: 'Variant B' }) });
    await approveLandingPageVersion(f.ctx, v.id);
    const exp = await createExperiment(f.ctx, {
      landingPageId: f.page.id,
      name: 'First visit',
      variantVersionId: v.id,
      baselineRate: 0.04,
      minDetectableEffect: 0.02,
      maxDurationDays: 14,
    });
    await startExperiment(f.ctx, exp.id);
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const rendered = await loadPublicLanding(f.page.slug, { visitorId: newSecretToken(), consent: 'unset' });
      const versionId = rendered!.version!.id;
      seen.add(versionId);
      const s = await establishSession({ slug: f.page.slug, versionId, consent: 'unset', visitorId: null, userAgent: IPHONE_UA, now: clock.now() });
      expect((await resolveSessionRef(s!.sessionRef))!.variantVersionId).toBe(versionId);
      const again = await loadPublicLanding(f.page.slug, { visitorId: s!.visitorId, consent: 'unset' });
      expect(again!.version!.id).toBe(versionId);
    }
    // Both arms are still served (the split is not collapsed onto one arm).
    expect(seen.size).toBe(2);
  });

  it('without a running test a fresh id is just a random id', () => {
    expect(newVisitorIdFor(null, 'lpv_aaaaaaaaaaaaaaaa')).toMatch(/^[a-z2-7]{32}$/);
  });
});

describe('fixes: publishing follows the offer state (TR-2)', () => {
  it('refuses to publish a page whose offer version is not approved', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const draftOffer = await createTestOfferVersion(f.ctx, f.productId, 'draft');
    const created = await createLandingPage(f.ctx, { productId: f.productId, offerVersionId: draftOffer, content: content(), slug: `mm-${randomToken(6)}` });
    await expect(publishLandingPageVersion(f.ctx, created.version.id)).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('fixes: measured sessions follow the consent mode (TR-3)', () => {
  it('opt_out: an unanswered visitor is measured; opt_in: only a granted one is', async () => {
    const clock = fixedClock();
    const out = await setupWorkspace(clock, { consentMode: 'opt_out' }, 'Out');
    await visit({ slug: out.page.slug, versionId: out.version.id }, clock.now(), { consent: 'unset' });
    expect((await funnelCounts(out.ctx, {})).sessions).toBe(1);

    const opt = await setupWorkspace(clock, { consentMode: 'opt_in' }, 'In');
    await visit({ slug: opt.page.slug, versionId: opt.version.id }, clock.now(), { consent: 'unset' });
    await visit({ slug: opt.page.slug, versionId: opt.version.id }, clock.now(), { consent: 'granted' });
    expect((await funnelCounts(opt.ctx, {})).sessions).toBe(1);
  });
});

describe('fixes: attribution needs an order of the workspace (TR-4)', () => {
  it('an unknown order id is refused and nothing is stored', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    await expect(attributeOrder(f.ctx, { orderId: newId('order'), sessionRef: null, paidAt: clock.now() })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('fixes: crawler names are still bots (TR-6)', () => {
  it.each([
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; SomeNewBot; +https://example.com)',
    'examplebot/1.0',
  ])('%s is a bot', (ua) => {
    expect(classifyRequest({ method: 'GET', header: headers({ 'user-agent': ua }) }).classification).toBe('bot');
  });

  it('a Cubot phone with an underscore model name is a human', () => {
    const ua = 'Mozilla/5.0 (Linux; Android 11; CUBOT_P40) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
    expect(classifyRequest({ method: 'GET', header: headers({ 'user-agent': ua }) }).classification).toBe('human');
  });
});
