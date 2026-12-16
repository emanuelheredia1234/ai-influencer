/**
 * Release test F3: the buyer declines optional analytics.
 * Expected: checkout and delivery work; optional trackers stay off; the order's source stays
 * unknown because no permitted link survives (REQUIREMENTS F3, O8, A6).
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { deliveries, entitlements, events, orders, sessionClicks } from '@/db/schema';
import { getOrder, salesSummary } from '@/server/commerce';
import { mockPay } from '@/server/providers/payments';
import { getAttribution, listUnlinkedOrders, recordBeaconEvents, resolveSessionRef } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, deliver, drain, sessionIdOf, setupShop } from '../commerce/helpers';

attachTestDb({ postgres: true });

describe('release: F3 the buyer declines optional analytics', () => {
  it('sells and delivers, records no tracking, and leaves the source unknown', async () => {
    const clock = fixedClock('2026-12-08T16:00:00.000Z');
    const shop = await setupShop(clock, { isDemo: true });
    const { ctx } = shop;

    // The buyer arrives through a tracked link, then declines analytics on the page.
    const { sessionRef } = await clickAndVisit(shop, 'declined');
    const session = await resolveSessionRef(sessionRef);
    expect(session).toMatchObject({ consent: 'declined', attributionPermitted: false, clickId: null });
    expect(await ctx.db((tx) => tx.select().from(sessionClicks).where(eq(sessionClicks.sessionId, session!.sessionId)))).toHaveLength(0);
    // Optional trackers stay off: page events are refused.
    expect(await recordBeaconEvents({ sessionRef, now: clock.now(), events: [{ type: 'page_view', clientEventId: 'pv-declined-1' }] })).toMatchObject({ accepted: 0, dropped: 'consent' });

    // Checkout still works with the necessary session reference.
    clock.advance(60_000);
    const started = await checkout(shop, sessionRef);
    const pending = await getOrder(ctx, started.orderId);
    expect(pending?.order).toMatchObject({ consentState: 'declined', linkId: null, clickId: null, campaignId: null, creativeId: null });

    clock.advance(60_000);
    await deliver(shop, await mockPay(ctx, await sessionIdOf(shop, started.orderId)));
    await drain(shop);

    // Paid and delivered.
    const rows = await ctx.db(async (tx) => ({
      order: (await tx.select().from(orders).where(eq(orders.id, started.orderId)))[0],
      entitlements: await tx.select().from(entitlements).where(eq(entitlements.orderId, started.orderId)),
      deliveries: await tx.select().from(deliveries).where(eq(deliveries.orderId, started.orderId)),
      events: await tx.select().from(events).where(and(eq(events.workspaceId, ctx.workspaceId), eq(events.sessionId, session!.sessionId))),
    }));
    expect(rows.order).toMatchObject({ status: 'paid' });
    expect(rows.entitlements).toHaveLength(1);
    expect(rows.deliveries.length).toBeGreaterThanOrEqual(1);
    // Not even the checkout start was recorded as an analytics event.
    expect(rows.events).toEqual([]);

    // The sale counts; its source is unknown.
    expect(await getAttribution(ctx, started.orderId)).toMatchObject({ status: 'unlinked', creditKind: 'none', label: 'unknown' });
    expect((await listUnlinkedOrders(ctx)).map((u) => u.orderId)).toContain(started.orderId);
    expect(await salesSummary(ctx, { period: '2026-12' })).toMatchObject({ paidOrders: 1, grossMinor: 1200, linkedOrders: 0 });
  });
});
