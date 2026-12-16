/**
 * O1: one local order per checkout intent, under real concurrency. Runs on embedded Postgres,
 * and on the real server when TEST_DATABASE_URL is set.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { orders } from '@/db/schema';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { checkout, clickAndVisit, setupShop } from './helpers';

attachTestDb({ postgres: true });

describe('checkout intent idempotency', () => {
  it('eight simultaneous submits of one intent create one order; distinct intents get distinct sequential numbers', async () => {
    const clock = fixedClock();
    const shop = await setupShop(clock);
    const { sessionRef } = await clickAndVisit(shop);

    const same = await Promise.all(Array.from({ length: 8 }, () => checkout(shop, sessionRef)));
    expect(new Set(same.map((s) => s.orderId)).size).toBe(1);
    expect(new Set(same.map((s) => s.redirectUrl)).size).toBe(1);

    const refs = await Promise.all(Array.from({ length: 6 }, () => clickAndVisit(shop)));
    const distinct = await Promise.all(refs.map((r) => checkout(shop, r.sessionRef)));
    const numbers = distinct.map((d) => d.orderNumber).sort();
    expect(new Set(numbers).size).toBe(6);
    expect(numbers).toEqual(['MM-002', 'MM-003', 'MM-004', 'MM-005', 'MM-006', 'MM-007']);

    const rows = await shop.ctx.db((tx) => tx.select().from(orders).where(eq(orders.workspaceId, shop.ctx.workspaceId)));
    expect(rows).toHaveLength(7);
    expect(rows.every((r) => r.status === 'awaiting_payment' && r.providerSessionId)).toBe(true);
  });
});
