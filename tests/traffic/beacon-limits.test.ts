import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { visitorSessions } from '@/db/schema';
import { MINUTE } from '@/lib/time';
import { updateSettings } from '@/server/core';
import { BEACON_LIMITS, MAX_BEACON_BYTES, attributeOrder, createLink, resetBeaconLimiter, resolveSessionRef, takeBeaconToken } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { click, clickIdFrom, insertOrder, setupWorkspace, visit, type Fixture } from './helpers';

// The request's cookie jar, as next/headers exposes it to the route.
const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (name: string) => void jar.values.delete(name),
  }),
}));

const { POST } = await import('@/app/api/t/route');

attachTestDb();
afterEach(() => {
  resetBeaconLimiter();
  jar.values.clear();
});

const pageOf = (f: Fixture) => ({ slug: f.page.slug, versionId: f.version.id });

function beacon(body: unknown, ip = '203.0.113.7'): Request {
  return new Request('https://studio.example/api/t', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, 'sec-fetch-site': 'same-origin' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('beacon rate limit (/api/t)', () => {
  it('a token bucket per address + session, and a larger one per address, refilled over time', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const { capacity } = BEACON_LIMITS.handshake.perSession;
    for (let i = 0; i < capacity; i++) expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.1', session: 's1', now })).toBe(true);
    expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.1', session: 's1', now })).toBe(false);
    // Another session behind the same address still gets through; so does the same session elsewhere.
    expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.1', session: 's2', now })).toBe(true);
    expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.2', session: 's1', now })).toBe(true);
    // Events have their own buckets.
    expect(takeBeaconToken({ action: 'events', clientKey: '198.51.100.1', session: 's1', now })).toBe(true);
    // A refill after a few seconds lets one more through.
    const later = new Date(now.getTime() + Math.ceil(MINUTE / BEACON_LIMITS.handshake.perSession.perMinute));
    expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.1', session: 's1', now: later })).toBe(true);
    expect(takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.1', session: 's1', now: later })).toBe(false);

    // The address bucket caps throwaway sessions from one address.
    resetBeaconLimiter();
    const perAddress = BEACON_LIMITS.handshake.perAddress.capacity;
    let passed = 0;
    for (let i = 0; i < perAddress + 10; i++) if (takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.9', session: null, now: new Date(now.getTime()) })) passed++;
    // A first visit has no session yet: all of them share the "new" session bucket of that address.
    expect(passed).toBe(capacity);
    resetBeaconLimiter();
    passed = 0;
    for (let i = 0; i < perAddress + 10; i++) if (takeBeaconToken({ action: 'handshake', clientKey: '198.51.100.9', session: `s${i}`, now })) passed++;
    expect(passed).toBe(perAddress);
  });

  it('the route answers 429 once a session handshakes too often, and keeps its size limit', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock);
    const session = { kind: 'session', slug: f.page.slug, versionId: f.version.id, consent: 'unset' };
    const first = await POST(beacon(session));
    expect(first.status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < BEACON_LIMITS.handshake.perSession.capacity; i++) statuses.push((await POST(beacon(session))).status);
    // The first visit drew from the "new session" bucket; the cookie it set has a full bucket of its own.
    expect(statuses.every((s) => s === 200)).toBe(true);
    const refused = await POST(beacon(session));
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('60');
    // Same visitor from another address: its own bucket.
    expect((await POST(beacon(session, '203.0.113.8'))).status).toBe(200);

    // Events: limited per address + session reference before anything is read.
    const { sessionRef } = (await first.json()) as { sessionRef: string };
    for (let i = 0; i < BEACON_LIMITS.events.perSession.capacity; i++) takeBeaconToken({ action: 'events', clientKey: '203.0.113.7', session: sessionRef, now: new Date() });
    const events = await POST(beacon({ kind: 'events', sessionRef, events: [{ type: 'page_view', clientEventId: 'pv-limit-1' }] }));
    expect(events.status).toBe(429);

    // The size limit still comes first.
    expect((await POST(beacon('x'.repeat(MAX_BEACON_BYTES + 1), '203.0.113.99'))).status).toBe(413);
  });
});

describe('consent mode per session', () => {
  it('a session is judged by the mode it answered under, not by a later settings change', async () => {
    const clock = fixedClock();
    // Opt-in: a visitor who did not answer is not measured.
    const f = await setupWorkspace(clock, { consentMode: 'opt_in' });
    const unanswered = await visit(pageOf(f), clock.now());
    const [row] = await f.ctx.db((tx) => tx.select().from(visitorSessions).where(eq(visitorSessions.id, unanswered.sessionId)));
    expect(row).toMatchObject({ consent: 'unset', consentMode: 'opt_in' });

    // The owner switches to opt-out afterwards: that visitor still was not measured.
    await updateSettings(f.ctx, { consentMode: 'opt_out' });
    expect(await resolveSessionRef(unanswered.sessionRef)).toMatchObject({ attributionPermitted: false, clickId: null });
    const order = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    expect(await attributeOrder(f.ctx, { orderId: order, sessionRef: unanswered.sessionRef, paidAt: clock.now() })).toMatchObject({
      status: 'unlinked',
      reasonCode: 'consent_declined',
    });
  });

  it('a session measured under opt-out keeps its credit after the workspace moves to opt-in', async () => {
    const clock = fixedClock();
    const f = await setupWorkspace(clock, { consentMode: 'opt_out' });
    const link = await createLink(f.ctx, {
      campaignId: f.campaignId,
      creativeId: f.creativeId,
      kind: 'placement',
      placementCode: 'P1',
      destination: { kind: 'landing_page', landingPageId: f.page.id },
    });
    const clicked = await click(link.slug, clock.now());
    if (clicked.kind !== 'redirect') throw new Error('expected a redirect');
    const clickId = clickIdFrom(clicked.location);
    const measured = await visit(pageOf(f), clock.now(), { clickRef: clickId });
    expect(measured.permitted).toBe(true);

    await updateSettings(f.ctx, { consentMode: 'opt_in' });
    clock.advance(MINUTE);
    const order = await insertOrder(f.ctx, { productId: f.productId, offerId: f.offerId, paidAt: clock.now() });
    expect(await attributeOrder(f.ctx, { orderId: order, sessionRef: measured.sessionRef, paidAt: clock.now() })).toMatchObject({
      status: 'linked',
      reasonCode: 'last_click',
    });
  });
});
