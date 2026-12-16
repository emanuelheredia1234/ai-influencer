'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getCtx, requireRole, runAction, type ActionResult } from '@/server/core';
import { reconcileOrder, refundOrder, reissueDelivery } from '@/server/commerce';

const orderId = z.string().regex(/^ord_[a-z2-7]{16}$/, 'That is not an order.');

/** Send the buyer their access again, without a second sale. Editors and owners. */
export async function reissueDeliveryAction(id: string): Promise<ActionResult<{ deliveryId: string }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const delivery = await reissueDelivery(ctx, orderId.parse(id));
    revalidatePath(`/app/orders/${id}`);
    return { deliveryId: delivery.id };
  });
}

/**
 * Refund through the payment provider. Owner only; the request key makes a double click refund
 * once. On success the page reloads without the review step (`?refund=`), so a refresh or a
 * second confirm cannot offer the same refund again; `?refunded=` shows what was refunded.
 */
export async function refundOrderAction(id: string, amountMinor: number, requestKey: string): Promise<ActionResult<never>> {
  return runAction(async () => {
    const input = z
      .object({ id: orderId, amountMinor: z.number().int().positive(), requestKey: z.string().regex(/^[A-Za-z0-9_-]{6,64}$/) })
      .parse({ id, amountMinor, requestKey });
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    await refundOrder(ctx, input.id, { amountMinor: input.amountMinor, requestKey: input.requestKey, reason: 'requested_by_customer' });
    revalidatePath(`/app/orders/${id}`);
    revalidatePath('/app/orders');
    redirect(`/app/orders/${input.id}?refunded=${input.amountMinor}`);
  });
}

/** Read the provider's current state for this order now. Editors and owners. */
export async function reconcileOrderAction(id: string): Promise<ActionResult<{ status: string; changed: boolean }>> {
  return runAction(async () => {
    const ctx = await getCtx();
    requireRole(ctx, 'editor');
    const result = await reconcileOrder(ctx, orderId.parse(id));
    revalidatePath(`/app/orders/${id}`);
    revalidatePath('/app', 'layout');
    return { status: result.status, changed: result.changed };
  });
}
