import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { activityLog, clicks } from '@/db/schema';
import { placeHold, releaseHolds } from '@/server/core';
import { checkExternalDestination, createLink, getLinkBySlug, listLinks, setLinkEnabled } from '@/server/traffic';
import { useTestDb as withTestDatabase } from '../helpers/db';
import { asRole, fixedClock } from '../helpers/factories';
import { click, clickIdFrom, setupWorkspace } from './helpers';

// Real Postgres when TEST_DATABASE_URL is set, embedded otherwise.
withTestDatabase({ postgres: true });

describe('creating links', () => {
  it('makes a short human slug from product and creative codes, and an opaque trace code', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, {
      campaignId: f.campaignId,
      creativeId: f.creativeId,
      placementCode: 'P1',
      destination: { kind: 'landing_page', landingPageId: f.page.id },
      channel: 'tiktok',
    });
    expect(link.slug).toMatch(/^mm-/);
    expect(link.code).toBe('L1');
    expect(link.placement).toBe('P1');
    expect(link.utm.source).toBe('tiktok');
    expect(link.utm.campaign).toBe(link.utm.campaign.toLowerCase());
    // The slug is globally unique: the same codes again get a suffix.
    const again = await createLink(f.ctx, {
      campaignId: f.campaignId,
      creativeId: f.creativeId,
      placementCode: 'P2',
      destination: { kind: 'landing_page', landingPageId: f.page.id },
    });
    expect(again.slug).not.toBe(link.slug);
    expect(again.code).toBe('L2');
    const entries = await f.ctx.db((tx) => tx.select().from(activityLog).where(and(eq(activityLog.workspaceId, f.ctx.workspaceId), eq(activityLog.action, 'link.created'))));
    expect(entries).toHaveLength(2);
    expect(entries[0]!.campaignId).toBe(f.campaignId);
  });

  it('refuses an invalid destination with a clear message (I2)', async () => {
    const f = await setupWorkspace(fixedClock());
    const make = (url: string) => createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'external', url } });
    await expect(make('ftp://seller.example.com/file')).rejects.toMatchObject({ code: 'invalid_destination', message: /Invalid destination/ });
    await expect(make('http://127.0.0.1/admin')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(make('http://localhost:3000/checkout')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(make('not a url')).rejects.toMatchObject({ code: 'invalid_destination' });
    await expect(make('https://seller.example.com/buy?email=jane@example.com')).rejects.toMatchObject({ code: 'invalid_destination', message: /personal data/ });
    await expect(
      createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: 'lp_doesnotexist0000' } }),
    ).rejects.toMatchObject({ code: 'invalid_destination' });
    // A failed network check refuses the link too.
    await expect(
      createLink(f.ctx, {
        placementCode: 'P1',
        destination: { kind: 'external', url: 'https://seller.example.com/monday-map' },
        destinationCheck: { ok: false, checkedAt: new Date().toISOString(), status: 404 },
      }),
    ).rejects.toMatchObject({ code: 'invalid_destination', message: /did not open/ });
    const ok = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'external', url: 'https://seller.example.com/monday-map' } });
    expect(ok.destinationUrl).toBe('https://seller.example.com/monday-map');
  });

  it('checks an external page with the safe fetcher, outside any transaction', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const ok = await checkExternalDestination('https://seller.example.com/x', {
      now,
      fetcher: async () => ({ finalUrl: 'https://seller.example.com/x', status: 200, contentType: 'text/html', charset: 'utf-8', bytes: 10, body: Buffer.from(''), text: '', redirects: [], remoteAddress: null }),
    });
    expect(ok).toMatchObject({ ok: true, status: 200 });
    const bad = await checkExternalDestination('https://seller.example.com/x', {
      now,
      fetcher: async () => {
        throw new Error('boom');
      },
    });
    expect(bad.ok).toBe(false);
  });

  it('refuses personal data in UTM fields and a creative on a shared profile link', async () => {
    const f = await setupWorkspace(fixedClock());
    await expect(
      createLink(f.ctx, {
        placementCode: 'P1',
        destination: { kind: 'landing_page', landingPageId: f.page.id },
        utm: { source: 'tiktok', medium: 'social', campaign: 'jane.doe@example.com' },
      }),
    ).rejects.toMatchObject({ code: 'invalid', message: /personal data/ });
    await expect(
      createLink(f.ctx, {
        placementCode: 'P1',
        destination: { kind: 'landing_page', landingPageId: f.page.id },
        utm: { source: 'tiktok', medium: 'social', campaign: 'c1', content: 'Jane Doe' },
      }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      createLink(f.ctx, { kind: 'profile_shared', creativeId: f.creativeId, placementCode: 'BIO', destination: { kind: 'landing_page', landingPageId: f.page.id } }),
    ).rejects.toMatchObject({ code: 'invalid', message: /profile link/ });
  });

  it('viewers cannot create links; an explicit taken slug is refused', async () => {
    const f = await setupWorkspace(fixedClock());
    await expect(createLink(asRole(f.ctx, 'viewer'), { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } })).rejects.toMatchObject({
      code: 'forbidden',
    });
    const first = await createLink(f.ctx, { slug: `t-${f.page.slug}`, placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    await expect(createLink(f.ctx, { slug: first.slug, placementCode: 'P2', destination: { kind: 'landing_page', landingPageId: f.page.id } })).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});

describe('/go/<slug>', () => {
  it('records a click with an id and passes only the opaque click id to the page', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, { campaignId: f.campaignId, creativeId: f.creativeId, placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    const result = await click(link.slug, clock.now());
    expect(result.kind).toBe('redirect');
    if (result.kind !== 'redirect') return;
    expect(result.location).toBe(`/p/${f.page.slug}?c=${result.clickId}`);
    expect([...new URL(result.location, 'https://x.test').searchParams.keys()]).toEqual(['c']);
    const stored = await f.ctx.db((tx) => tx.select().from(clicks).where(eq(clicks.id, result.clickId!)));
    expect(stored[0]).toMatchObject({ classification: 'human', device: 'mobile', linkId: link.id });
  });

  it('adds UTM tags to an external destination', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, {
      campaignId: f.campaignId,
      placementCode: 'P1',
      channel: 'youtube',
      destination: { kind: 'external', url: 'https://seller.example.com/monday-map?ref=shop' },
    });
    const result = await click(link.slug, clock.now());
    if (result.kind !== 'redirect') throw new Error('expected a redirect');
    const url = new URL(result.location);
    expect(url.searchParams.get('ref')).toBe('shop');
    expect(url.searchParams.get('utm_source')).toBe('youtube');
    expect(url.searchParams.get('utm_medium')).toBe('social');
  });

  it('still redirects when recording the click fails', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    const failing = await click(link.slug, clock.now(), {
      writer: async () => {
        throw new Error('database unavailable');
      },
    });
    expect(failing).toMatchObject({ kind: 'redirect', location: `/p/${f.page.slug}`, clickId: null, recorded: false });
    const slow = await click(link.slug, clock.now(), { writer: () => new Promise(() => undefined) });
    expect(slow).toMatchObject({ kind: 'redirect', recorded: false });
  });

  it('flags previews and bots, still redirects them, and keeps them out of click totals', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    const preview = await click(link.slug, clock.now(), { ua: 'facebookexternalhit/1.1' });
    const head = await click(link.slug, clock.now(), { method: 'HEAD' });
    const bot = await click(link.slug, clock.now(), { ua: 'curl/8.0' });
    await click(link.slug, clock.now());
    for (const r of [preview, head, bot]) {
      expect(r.kind).toBe('redirect');
      if (r.kind === 'redirect') expect(clickIdFrom(r.location)).toBeNull();
    }
    const [summary] = await listLinks(f.ctx);
    expect(summary).toMatchObject({ clicks: 1, filteredClicks: 3 });
  });

  it('a held link shows the neutral page; a disabled link stops; release restores it', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'external', url: 'https://seller.example.com/monday-map' } });
    await placeHold(f.ctx, { subjectType: 'link', subjectId: link.id, reasonCode: 'price_mismatch', reason: 'Checkout price changed.' });
    expect((await click(link.slug, clock.now())).kind).toBe('held');
    await expect(setLinkEnabled(f.ctx, link.id, false)).rejects.toMatchObject({ code: 'held' });
    await releaseHolds(f.ctx, { subjectType: 'link', subjectId: link.id }, 'Price confirmed.');
    expect((await click(link.slug, clock.now())).kind).toBe('redirect');

    await setLinkEnabled(f.ctx, link.id, false);
    expect((await click(link.slug, clock.now())).kind).toBe('disabled');
    await setLinkEnabled(f.ctx, link.id, true);
    expect((await click(link.slug, clock.now())).kind).toBe('redirect');
  });

  it('a link to a held landing page shows the neutral page', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await createLink(f.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: f.page.id } });
    await placeHold(f.ctx, { subjectType: 'landing_page', subjectId: f.page.id, reasonCode: 'price_mismatch', reason: 'Checkout price changed.' });
    const result = await click(link.slug, clock.now());
    expect(result.kind).toBe('held');
  });

  it('public slug lookup finds each workspace’s own link and nothing else', async () => {
    const clock = fixedClock();
    const a = await setupWorkspace(clock, {}, 'Workspace A');
    const b = await setupWorkspace(clock, {}, 'Workspace B');
    const la = await createLink(a.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: a.page.id } });
    const lb = await createLink(b.ctx, { placementCode: 'P1', destination: { kind: 'landing_page', landingPageId: b.page.id } });
    expect(la.slug).not.toBe(lb.slug);
    expect((await getLinkBySlug(la.slug))?.workspaceId).toBe(a.ctx.workspaceId);
    expect((await getLinkBySlug(lb.slug))?.workspaceId).toBe(b.ctx.workspaceId);
    expect(await getLinkBySlug('no-such-link')).toBeNull();
    expect(await getLinkBySlug('../etc')).toBeNull();
    // A click on B's link is stored in B only.
    const r = await click(lb.slug, clock.now());
    if (r.kind !== 'redirect') throw new Error('expected a redirect');
    const owner = await withSystem((tx) => tx.select({ ws: clicks.workspaceId }).from(clicks).where(eq(clicks.id, r.clickId!)));
    expect(owner[0]!.ws).toBe(b.ctx.workspaceId);
    expect(await listLinks(a.ctx)).toHaveLength(1);
    // B cannot point a link at A's page.
    await expect(createLink(b.ctx, { placementCode: 'P2', destination: { kind: 'landing_page', landingPageId: a.page.id } })).rejects.toMatchObject({
      code: 'invalid_destination',
    });
  });
});
