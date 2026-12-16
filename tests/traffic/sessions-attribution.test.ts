import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { activityLog, events, sessionClicks, visitorSessions } from '@/db/schema';
import { DAY, HOUR, MINUTE } from '@/lib/time';
import {
  EVENTS_PER_SESSION_PER_MINUTE,
  attributeOrder,
  createLink,
  funnelCounts,
  getAttribution,
  listUnlinkedOrders,
  recordBeaconEvents,
  recordServerEvent,
  resolveSessionRef,
  trackingHealth,
} from '@/server/traffic';
import { useTestDb as withTestDatabase } from '../helpers/db';
import { asPublic, asRole, fixedClock } from '../helpers/factories';
import { click, clickIdFrom, insertOrder, setupWorkspace, visit, type Fixture } from './helpers';

// Real Postgres when TEST_DATABASE_URL is set, embedded otherwise.
withTestDatabase({ postgres: true });

async function linkTo(f: Fixture, kind: 'placement' | 'profile_shared' | 'test' = 'placement', placementCode = 'P1') {
  return createLink(f.ctx, {
    campaignId: f.campaignId,
    creativeId: kind === 'profile_shared' ? null : f.creativeId,
    kind,
    placementCode,
    destination: { kind: 'landing_page', landingPageId: f.page.id },
  });
}

async function clickThrough(f: Fixture, slug: string, now: Date, opts: { ua?: string; test?: boolean } = {}) {
  const r = await click(slug, now, opts);
  if (r.kind !== 'redirect') throw new Error(`expected a redirect, got ${r.kind}`);
  return clickIdFrom(r.location);
}

const pageOf = (f: Fixture) => ({ slug: f.page.slug, versionId: f.version.id });

describe('sessions', () => {
  it('binds the click to a first-party session and resolves the reference for checkout', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const clickId = await clickThrough(f, link.slug, clock.now());
    expect(clickId).toMatch(/^clk_/);
    const s = await visit(pageOf(f), clock.now(), { clickRef: clickId });
    expect(s.permitted).toBe(true);
    expect(s.sessionRef).not.toContain('@');
    const resolved = await resolveSessionRef(s.sessionRef);
    expect(resolved).toMatchObject({
      workspaceId: f.ctx.workspaceId,
      sessionId: s.sessionId,
      landingPageVersionId: f.version.id,
      clickId,
      consent: 'unset',
      attributionPermitted: true,
    });
    // Same cookie on a second view reuses the session.
    const again = await visit(pageOf(f), clock.now(), { sessionToken: s.sessionToken });
    expect(again.sessionId).toBe(s.sessionId);
    // A tampered reference resolves to nothing.
    expect(await resolveSessionRef(s.sessionRef.replace(/.$/, (ch) => (ch === 'a' ? 'b' : 'a')))).toBeNull();
    expect(await resolveSessionRef('garbage')).toBeNull();
  });

  it('a session cookie from another workspace is not reused, and server events stay in their workspace', async () => {
    const clock = fixedClock();
    const a = await setupWorkspace(clock, {}, 'A');
    const b = await setupWorkspace(clock, {}, 'B');
    const sa = await visit(pageOf(a), clock.now());
    const sb = await visit(pageOf(b), clock.now(), { sessionToken: sa.sessionToken });
    expect(sb.sessionId).not.toBe(sa.sessionId);
    expect((await resolveSessionRef(sb.sessionRef))?.workspaceId).toBe(b.ctx.workspaceId);
    // B's context cannot record an event on A's session.
    expect(await recordServerEvent(b.ctx, { sessionRef: sa.sessionRef, type: 'checkout_start' })).toEqual({ recorded: false, duplicate: false });
    expect(await recordServerEvent(a.ctx, { sessionRef: sa.sessionRef, type: 'checkout_start', clientEventId: 'order-1-start' })).toEqual({
      recorded: true,
      duplicate: false,
    });
    expect(await recordServerEvent(a.ctx, { sessionRef: sa.sessionRef, type: 'checkout_start', clientEventId: 'order-1-start' })).toEqual({
      recorded: false,
      duplicate: true,
    });
    // B attributing an order with A's reference finds no session.
    const order = await insertOrder(b.ctx, { productId: b.productId, offerId: b.offerId, paidAt: clock.now() });
    const attribution = await attributeOrder(b.ctx, { orderId: order, sessionRef: sa.sessionRef, paidAt: clock.now() });
    expect(attribution).toMatchObject({ status: 'unlinked', reasonCode: 'no_session' });
  });

  it('deduplicates beacon events, binds them to session and link, and rate limits per session', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const clickId = await clickThrough(f, link.slug, clock.now());
    const s = await visit(pageOf(f), clock.now(), { clickRef: clickId });
    const first = await recordBeaconEvents({
      sessionRef: s.sessionRef,
      now: clock.now(),
      events: [
        { type: 'page_view', clientEventId: 'pv-00000001' },
        { type: 'scroll_50', clientEventId: 'sc-00000001' },
        { type: 'sample_click', clientEventId: 'sm-00000001', meta: { asset: 'page-4' } },
      ],
    });
    expect(first).toEqual({ accepted: 3, duplicates: 0, dropped: null });
    const retry = await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'page_view', clientEventId: 'pv-00000001' }] });
    expect(retry).toEqual({ accepted: 0, duplicates: 1, dropped: null });
    const rows = await f.ctx.db((tx) => tx.select().from(events).where(eq(events.sessionId, s.sessionId)));
    expect(rows.map((r) => r.type).sort()).toEqual(['pageview', 'sample_click', 'scroll_50']);
    expect(rows.every((r) => r.linkId === link.id && r.landingPageId === f.page.id)).toBe(true);
    // Exposure is refused for a session that is not in a test.
    expect((await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'exposure', clientEventId: 'ex-00000001' }] })).accepted).toBe(0);

    let accepted = 3;
    for (let i = 0; accepted < EVENTS_PER_SESSION_PER_MINUTE; i++) {
      const batch = Array.from({ length: 10 }, (_, j) => ({ type: 'scroll_25' as const, clientEventId: `bulk-${i}-${j}-xxxx` }));
      accepted += (await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: batch })).accepted;
    }
    expect(accepted).toBe(EVENTS_PER_SESSION_PER_MINUTE);
    const limited = await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'cta_click', clientEventId: 'cta-0000001' }] });
    expect(limited.dropped).toBe('rate_limited');
    clock.advance(2 * MINUTE);
    expect((await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'cta_click', clientEventId: 'cta-0000001' }] })).accepted).toBe(1);
  });
});

describe('consent declined (F3)', () => {
  it('keeps trackers off, removes bound clicks and leaves the order source unknown; checkout reference still works', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const clickId = await clickThrough(f, link.slug, clock.now());
    const before = await visit(pageOf(f), clock.now(), { clickRef: clickId });
    expect(before.permitted).toBe(true);

    const declined = await visit(pageOf(f), clock.now(), { clickRef: clickId, consent: 'declined', sessionToken: before.sessionToken });
    expect(declined.permitted).toBe(false);
    expect(declined.visitorId).toBeNull();
    const bound = await f.ctx.db((tx) => tx.select().from(sessionClicks).where(eq(sessionClicks.sessionId, declined.sessionId)));
    expect(bound).toHaveLength(0);

    const resolved = await resolveSessionRef(declined.sessionRef);
    expect(resolved).toMatchObject({ consent: 'declined', attributionPermitted: false, clickId: null, landingPageVersionId: f.version.id });
    expect(await recordBeaconEvents({ sessionRef: declined.sessionRef, now: clock.now(), events: [{ type: 'page_view', clientEventId: 'pv-declined1' }] })).toMatchObject({
      accepted: 0,
      dropped: 'consent',
    });
    expect((await recordServerEvent(f.ctx, { sessionRef: declined.sessionRef, type: 'checkout_start' })).recorded).toBe(false);

    const order = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    const attribution = await attributeOrder(f.ctx, { orderId: order, sessionRef: declined.sessionRef, paidAt: clock.now() });
    expect(attribution).toMatchObject({ status: 'unlinked', creditKind: 'none', label: 'unknown', reasonCode: 'consent_declined', linkId: null });
    const unlinked = await listUnlinkedOrders(f.ctx);
    expect(unlinked.map((u) => u.orderId)).toContain(order);
  });

  it('opt-in workspaces bind nothing until consent is granted', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock, { consentMode: 'opt_in' });
    const link = await linkTo(f);
    const clickId = await clickThrough(f, link.slug, clock.now());
    const unset = await visit(pageOf(f), clock.now(), { clickRef: clickId });
    expect(unset.permitted).toBe(false);
    expect((await resolveSessionRef(unset.sessionRef))?.clickId).toBeNull();
    const granted = await visit(pageOf(f), clock.now(), { clickRef: clickId, consent: 'granted', sessionToken: unset.sessionToken });
    expect(granted.permitted).toBe(true);
    expect((await resolveSessionRef(granted.sessionRef))?.clickId).toBe(clickId);
  });
});

describe('attribution (A5)', () => {
  it('two clicks: last wins, first touch kept, credited once per order, logged with the order id', async () => {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const f = await setupWorkspace(clock);
    const a = await linkTo(f, 'placement', 'P1');
    const b = await linkTo(f, 'placement', 'P2');
    const c1 = await clickThrough(f, a.slug, clock.now());
    const s = await visit(pageOf(f), clock.now(), { clickRef: c1 });
    clock.advance(2 * DAY);
    const c2 = await clickThrough(f, b.slug, clock.now());
    await visit(pageOf(f), clock.now(), { clickRef: c2, sessionToken: s.sessionToken });
    clock.advance(HOUR);
    const order = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    const first = await attributeOrder(asSystemish(f), { orderId: order, sessionRef: s.sessionRef, paidAt: clock.now() });
    expect(first).toMatchObject({
      status: 'linked',
      creditKind: 'creative',
      label: 'observed',
      reasonCode: 'last_click',
      clickId: c2,
      linkId: b.id,
      creativeId: f.creativeId,
      campaignId: f.campaignId,
      firstTouchClickId: c1,
      firstTouchLinkId: a.id,
      ruleVersion: 'last-click-7d.v1',
    });
    // Idempotent: a second call (even with other inputs) returns the stored row.
    const second = await attributeOrder(f.ctx, { orderId: order, sessionRef: null, paidAt: clock.now() });
    expect(second.id).toBe(first.id);
    expect(second.clickId).toBe(c2);
    expect((await getAttribution(f.ctx, order))?.id).toBe(first.id);
    const logged = await f.ctx.db((tx) =>
      tx.select().from(activityLog).where(and(eq(activityLog.orderId, order), eq(activityLog.action, 'attribution.linked'))),
    );
    expect(logged).toHaveLength(1);
  });

  it('window edge: a click exactly seven days before payment counts; older is outside the window', async () => {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const c = await clickThrough(f, link.slug, clock.now());
    const s = await visit(pageOf(f), clock.now(), { clickRef: c });
    const onEdge = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: new Date(clock.now().getTime() + 7 * DAY) });
    expect(await attributeOrder(f.ctx, { orderId: onEdge, sessionRef: s.sessionRef, paidAt: new Date(clock.now().getTime() + 7 * DAY) })).toMatchObject({
      status: 'linked',
      clickId: c,
    });
    const late = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: new Date(clock.now().getTime() + 7 * DAY + 1) });
    expect(await attributeOrder(f.ctx, { orderId: late, sessionRef: s.sessionRef, paidAt: new Date(clock.now().getTime() + 7 * DAY + 1) })).toMatchObject({
      status: 'unlinked',
      reasonCode: 'outside_window',
      firstTouchClickId: c,
    });
  });

  it('profile links get profile credit only; test clicks count only for test orders; no session is unlinked', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const bio = await linkTo(f, 'profile_shared', 'BIO');
    const cp = await clickThrough(f, bio.slug, clock.now());
    const sp = await visit(pageOf(f), clock.now(), { clickRef: cp });
    const o1 = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    expect(await attributeOrder(f.ctx, { orderId: o1, sessionRef: sp.sessionRef, paidAt: clock.now() })).toMatchObject({
      creditKind: 'profile',
      reasonCode: 'profile_click',
      campaignId: f.campaignId,
      creativeId: null,
      linkId: bio.id,
    });

    const testLink = await linkTo(f, 'test', 'T1');
    const ct = await clickThrough(f, testLink.slug, clock.now());
    const st = await visit(pageOf(f), clock.now(), { clickRef: ct });
    const live = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    expect(await attributeOrder(f.ctx, { orderId: live, sessionRef: st.sessionRef, paidAt: clock.now() })).toMatchObject({
      status: 'unlinked',
      reasonCode: 'no_eligible_click',
    });
    const testOrder = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now(), isTest: true });
    expect(await attributeOrder(f.ctx, { orderId: testOrder, sessionRef: st.sessionRef, paidAt: clock.now() })).toMatchObject({
      status: 'linked',
      clickId: ct,
    });

    const direct = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    expect(await attributeOrder(f.ctx, { orderId: direct, sessionRef: null, paidAt: clock.now() })).toMatchObject({ status: 'unlinked', reasonCode: 'no_session' });
    const unlinked = await listUnlinkedOrders(f.ctx, '2026-12');
    expect(unlinked.map((u) => u.reasonCode).sort()).toEqual(['no_eligible_click', 'no_session']);
    expect(await listUnlinkedOrders(f.ctx, '2026-11')).toHaveLength(0);
  });

  it('visitors and viewers cannot attribute', async () => {
    const f = await setupWorkspace(fixedClock());
    await expect(attributeOrder(asPublic(f.ctx), { orderId: 'ord_x', sessionRef: null, paidAt: new Date() })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(attributeOrder(asRole(f.ctx, 'viewer'), { orderId: 'ord_x', sessionRef: null, paidAt: new Date() })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('counting helpers', () => {
  it('counts human clicks, measured sessions and page events by link and period; blanks what external links cannot see', async () => {
    const clock = fixedClock('2026-12-05T12:00:00Z');
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const c1 = await clickThrough(f, link.slug, clock.now());
    await click(link.slug, clock.now(), { ua: 'facebookexternalhit/1.1' });
    await click(link.slug, clock.now(), { test: true });
    const c2 = await clickThrough(f, link.slug, clock.now());
    const s1 = await visit(pageOf(f), clock.now(), { clickRef: c1 });
    const s2 = await visit(pageOf(f), clock.now(), { clickRef: c2 });
    await visit(pageOf(f), clock.now(), { consent: 'declined' });
    await recordBeaconEvents({
      sessionRef: s1.sessionRef,
      now: clock.now(),
      events: [
        { type: 'page_view', clientEventId: 'a-pv-0001' },
        { type: 'scroll_25', clientEventId: 'a-s25-001' },
        { type: 'scroll_50', clientEventId: 'a-s50-001' },
        { type: 'sample_click', clientEventId: 'a-smp-001' },
      ],
    });
    await recordBeaconEvents({ sessionRef: s2.sessionRef, now: clock.now(), events: [{ type: 'scroll_25', clientEventId: 'b-s25-001' }] });
    await recordServerEvent(f.ctx, { sessionRef: s2.sessionRef, type: 'checkout_start', clientEventId: 'order-2-start' });

    const byLink = await funnelCounts(f.ctx, { period: '2026-12', linkId: link.id });
    expect(byLink).toMatchObject({
      clicks: 2,
      sessions: 2,
      scroll: { p25: 2, p50: 1, p75: 0, p100: 0 },
      sampleClicks: 1,
      checkoutStarts: 1,
      excluded: { preview: 1, test: 1, bot: 0, prefetch: 0 },
    });
    expect(byLink.labels.sessions).toBe('observed');
    const all = await funnelCounts(f.ctx, { period: '2026-12' });
    expect(all.sessions).toBe(2);
    expect((await funnelCounts(f.ctx, { period: '2026-11' })).clicks).toBe(0);

    const external = await createLink(f.ctx, { placementCode: 'X1', destination: { kind: 'external', url: 'https://seller.example.com/mm' } });
    await click(external.slug, clock.now());
    const ext = await funnelCounts(f.ctx, { linkId: external.id });
    expect(ext).toMatchObject({ clicks: 1, sessions: null, sampleClicks: null, checkoutStarts: null });
    expect(ext.labels.sessions).toBe('unknown');
  });

  it('tracking health turns quiet when clicks arrive and the page sends nothing', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const link = await linkTo(f);
    const c = await clickThrough(f, link.slug, clock.now());
    const s = await visit(pageOf(f), clock.now(), { clickRef: c });
    await recordBeaconEvents({ sessionRef: s.sessionRef, now: clock.now(), events: [{ type: 'page_view', clientEventId: 'pv-health-1' }] });
    expect((await trackingHealth(f.ctx, { quietMinutes: 60 })).quiet).toBe(false);
    clock.advance(3 * HOUR);
    await clickThrough(f, link.slug, clock.now());
    clock.advance(10 * MINUTE);
    const health = await trackingHealth(f.ctx, { quietMinutes: 60 });
    expect(health.quiet).toBe(true);
    expect(health.lastClickAt).not.toBeNull();
    const sessionsRows = await f.ctx.db((tx) => tx.select().from(visitorSessions).where(eq(visitorSessions.workspaceId, f.ctx.workspaceId)));
    expect(sessionsRows.length).toBe(1);
  });
});

function asSystemish(f: Fixture) {
  return { ...f.ctx, actor: { type: 'system' as const, id: null, role: null, name: 'Commerce' } };
}
