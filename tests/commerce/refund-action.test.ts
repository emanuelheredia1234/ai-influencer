/**
 * The refund step of /app/orders/[id] (REQUIREMENTS O5): after a successful refund the owner is
 * sent back to the order without the review step (`?refund=`), and confirming the same review
 * again (a second click, the back button) refunds nothing more, because its request key is
 * derived from the order's refunded total, not drawn per render.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';

const session = vi.hoisted(() => ({ ctx: null as Ctx | null }));

vi.mock('@/server/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/core')>();
  return { ...actual, getCtx: async () => session.ctx! };
});
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { refundOrderAction } = await import('@/app/(studio)/app/orders/[id]/actions');
const { getOrder, payMockCheckout } = await import('@/server/commerce');
const { useTestDb: attachTestDb } = await import('../helpers/db');
const { fixedClock } = await import('../helpers/factories');
const { checkout, setupShop } = await import('./helpers');

attachTestDb();

async function confirm(orderId: string, amountMinor: number, requestKey: string): Promise<string> {
  try {
    const result = await refundOrderAction(orderId, amountMinor, requestKey);
    return JSON.stringify(result);
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? '';
    if (digest.startsWith('NEXT_REDIRECT')) return digest.split(';')[2] ?? digest;
    throw error;
  }
}

describe('order refund action', () => {
  it('redirects without the review step, and the same confirmation twice refunds once', async () => {
    const clock = fixedClock(new Date().toISOString());
    const shop = await setupShop(clock, { name: 'Refund shop' });
    const { orderId } = await checkout(shop, null);
    await payMockCheckout(orderId, {}, { now: clock.now });
    session.ctx = shop.ctx;

    const before = (await getOrder(shop.ctx, orderId))!.order;
    // The key the page derives from the refunded total and the reviewed amount.
    const key = `refund-${before.refundedMinor}-300`;
    expect(await confirm(orderId, 300, key)).toBe(`/app/orders/${orderId}?refunded=300`);
    await confirm(orderId, 300, key);

    const after = (await getOrder(shop.ctx, orderId))!.order;
    expect(after.refundedMinor - before.refundedMinor).toBe(300);
  });
});
