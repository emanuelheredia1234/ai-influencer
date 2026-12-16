'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getOptionalCtx, runAction, type ActionResult } from '@/server/core';
import { cancelMockCheckout, failMockCheckout, payMockCheckout } from '@/server/commerce';

const orderIdSchema = z.string().regex(/^ord_[a-z2-7]{16}$/, 'This test checkout is not valid.');
const paySchema = z.object({ email: z.string().max(320).optional() });

/** TEST CHECKOUT: simulate a successful payment, then go to the order page. */
export async function payAction(orderId: string, _previous: ActionResult<never> | null, formData: FormData): Promise<ActionResult<never>> {
  return runAction(async () => {
    const id = orderIdSchema.parse(orderId);
    const email = paySchema.parse({ email: formData.get('email') || undefined }).email;
    const viewer = await getOptionalCtx();
    const { redirectUrl } = await payMockCheckout(id, { email: email ?? null }, { viewer: { workspaceId: viewer?.workspaceId ?? null, role: viewer?.actor.role ?? null } });
    redirect(redirectUrl);
  });
}

/** TEST CHECKOUT: simulate a declined card. The checkout stays open. */
export async function failAction(orderId: string, _previous: ActionResult<{ failures: number }> | null, _formData: FormData) {
  return runAction(async () => failMockCheckout(orderIdSchema.parse(orderId)));
}

/** TEST CHECKOUT: leave without paying; the checkout closes and the buyer returns to the page. */
export async function cancelAction(orderId: string, _previous: ActionResult<never> | null, _formData: FormData): Promise<ActionResult<never>> {
  return runAction(async () => {
    const { redirectUrl } = await cancelMockCheckout(orderIdSchema.parse(orderId));
    redirect(redirectUrl);
  });
}
