/**
 * Release 04 exit test: a missing order feed disables sales-based recommendations, and a
 * rollback restores the prior page (REQUIREMENTS M4, Q4, K2, X2, X4).
 */
import { describe, expect, it } from 'vitest';
import { dashboard, recommendation } from '@/server/measurement';
import { addLandingPageVersion, createLink, loadPublicLanding, publishLandingPageVersion, rollbackLandingPage } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { NOW, PERIOD, QUIET_GAP, seedMondayMap } from '../measurement/helpers';
import { click, content, setupWorkspace } from '../traffic/helpers';

attachTestDb({ postgres: true });

describe('release 04: optimization', () => {
  it('with clicks but no order feed, the studio reports traffic and makes no sales recommendation', async () => {
    const clock = fixedClock(NOW);
    const f = await setupWorkspace(clock, {}, 'Clicks only');
    const link = await createLink(f.ctx, { campaignId: f.campaignId, creativeId: f.creativeId, placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    for (let i = 0; i < 5; i++) await click(link.slug, clock.now());

    const rec = await recommendation(f.ctx, { period: PERIOD });
    expect(rec.status).toBe('disabled');
    expect(rec.feed.status).toBe('missing');
    expect(rec.verdict).toBeNull();
    expect(rec.readings).toBeNull();
    const dash = await dashboard(f.ctx, { period: PERIOD });
    // Sales are unknown (blank), not zero.
    expect(dash.currencies[0]).toMatchObject({ paidOrders: null, contributionMinor: null, salesEvidence: 'unknown' });
  });

  it('a feed that goes quiet suspends the recommendation; the figures stay visible', async () => {
    const clock = fixedClock(NOW);
    const { ctx } = await seedMondayMap(clock, { name: 'Quiet feed' });
    expect((await recommendation(ctx, { period: PERIOD })).status).toBe('ready');
    clock.advance(QUIET_GAP);
    const rec = await recommendation(ctx, { period: PERIOD });
    expect(rec.status).toBe('disabled');
    expect(rec.feed.status).toBe('quiet');
    expect(rec.disabledReason).toMatch(/went quiet/);
    expect((await dashboard(ctx, { period: PERIOD })).currencies[0]!.contributionMinor).toBe(13230);
  });

  it('rollback restores the prior page', async () => {
    const f = await setupWorkspace(fixedClock(NOW), {}, 'Rollback');
    const original = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(original?.version?.content.headline).toBe('Plan meals and errands together');

    const variant = await addLandingPageVersion(f.ctx, f.page.id, { content: content({ headline: 'A calmer week in one page', order: ['sample', 'headline', 'cta'] }) });
    await publishLandingPageVersion(f.ctx, variant.id);
    expect((await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' }))?.version?.content.headline).toBe('A calmer week in one page');

    const rolled = await rollbackLandingPage(f.ctx, f.page.id, { reason: 'Inconclusive test: keep the original.' });
    expect(rolled.currentVersionId).toBe(f.version.id);
    const restored = await loadPublicLanding(f.page.slug, { visitorId: null, consent: 'unset' });
    expect(restored?.version?.id).toBe(f.version.id);
    expect(restored?.version?.content).toEqual(original?.version?.content);
  });
});
