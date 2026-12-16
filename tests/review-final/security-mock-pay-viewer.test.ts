/**
 * Review (security, roles): in a real workspace the test checkout lets "a signed-in member" of
 * the workspace complete a simulated payment. `payAction` passes only the session's workspace
 * id to `payMockCheckout`, so a read-only viewer qualifies: the order becomes paid, an
 * entitlement is granted and the delivery is queued. Viewers are read-only everywhere else.
 *
 * Expected: only owners and editors of the workspace may complete a simulated payment in a real
 * workspace; a viewer gets a forbidden result and the order stays unpaid.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';

const session = vi.hoisted(() => ({ ctx: null as Ctx | null }));

vi.mock('@/server/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/core')>();
  return { ...actual, getOptionalCtx: async () => session.ctx };
});

const { payAction } = await import('@/app/(public)/checkout/mock/[orderId]/actions');
const { getOrder } = await import('@/server/commerce');
const { useTestDb: attachTestDb } = await import('../helpers/db');
const { createTestMember, fixedClock } = await import('../helpers/factories');
const { checkout, setupShop } = await import('../commerce/helpers');

attachTestDb();

describe('review security: simulated payment by a read-only member', () => {
  it('refuses a viewer of the workspace', async () => {
    // payAction reads wall time, so the shop's clock starts now.
    const clock = fixedClock(new Date().toISOString());
    const shop = await setupShop(clock, { name: 'Real shop' });
    const { orderId } = await checkout(shop, null);
    const viewer = await createTestMember(shop.ctx, 'viewer', 'Read-only member');
    session.ctx = viewer.ctx;

    let result: Awaited<ReturnType<typeof payAction>> | 'redirected';
    try {
      result = await payAction(orderId, null, new FormData());
    } catch (error) {
      // redirect() to the order page means the payment went through.
      if ((error as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) result = 'redirected';
      else throw error;
    }
    expect(result).toMatchObject({ ok: false, code: 'forbidden' });
    const detail = await getOrder(shop.ctx, orderId);
    expect(detail?.order.status).not.toBe('paid');
  });
});
