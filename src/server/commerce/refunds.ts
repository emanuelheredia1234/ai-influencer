/**
 * Owner refunds through the provider (REQUIREMENTS O5, W3: refunds stay operational while paused).
 *
 * The refund is requested from the provider with an idempotency key per request, then the order
 * is reconciled: the local refund row, the order's refunded total and the ledger entry all come
 * from the provider's state, exactly as when the provider's own event arrives.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { orders, refunds } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { formatMoney } from '@/lib/money';
import { logActivity, requireRole, type Ctx } from '@/server/core';
import { resolveCredential } from '@/server/providers/credentials';
import { mapStripeError, mockRefund, stripeClient } from '@/server/providers/payments';
import { reconcileOrder, type ReconcileResult } from './reconcile';
import { assertOutsideScope } from './shared';
import { ingestPaymentEvent } from './webhooks';

export const refundInputSchema = z.object({
  amountMinor: z.number().int().positive('The refund must be more than zero.'),
  /** One key per refund request (a form nonce): a double click refunds once. */
  requestKey: z.string().regex(/^[A-Za-z0-9_-]{6,64}$/, 'The refund request key is invalid.'),
  reason: z.enum(['requested_by_customer', 'duplicate', 'fraudulent']).optional(),
});

/** How much of a paid order can still be refunded (succeeded and pending refunds count). */
export async function refundableMinor(ctx: Ctx, orderId: string): Promise<{ order: typeof orders.$inferSelect; refundableMinor: number }> {
  return ctx.db(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!order) throw new NotFoundError('Order');
    const rows = await tx
      .select({ amountMinor: refunds.amountMinor })
      .from(refunds)
      .where(and(eq(refunds.workspaceId, ctx.workspaceId), eq(refunds.orderId, order.id), inArray(refunds.status, ['succeeded', 'pending'])));
    const used = rows.reduce((t, r) => t + r.amountMinor, 0);
    return { order, refundableMinor: order.status === 'paid' ? Math.max(0, order.amountMinor - used) : 0 };
  });
}

/** Refund part or all of a paid order through its provider. Owner only. */
export async function refundOrder(ctx: Ctx, orderId: string, rawInput: z.input<typeof refundInputSchema>): Promise<ReconcileResult> {
  requireRole(ctx, 'owner');
  assertOutsideScope('refundOrder');
  const input = refundInputSchema.parse(rawInput);
  const { order, refundableMinor: available } = await refundableMinor(ctx, orderId);
  if (order.status !== 'paid') throw new BlockedError('not_paid', `Order ${order.number} is not paid, so there is nothing to refund.`);
  if (input.amountMinor > available) {
    throw new ValidationError(`At most ${formatMoney(available, order.currency)} of order ${order.number} can still be refunded.`, {
      fieldErrors: { amount: ['More than the refundable amount.'] },
    });
  }
  const key = sha256Hex(`${order.id}|${input.requestKey}`).slice(0, 24);

  if (order.provider === 'mock') {
    if (!order.providerSessionId) throw new BlockedError('provider_unavailable', 'This order has no test checkout to refund.');
    const event = await mockRefund(ctx, order.providerSessionId, {
      providerRefundId: `mre_${key}`,
      amountMinor: input.amountMinor,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    // The mock provider does not call back: deliver its event to our own intake, as a webhook would.
    await ingestPaymentEvent('mock', event.rawBody, event.headers, { now: ctx.now() });
  } else {
    const credential = await resolveCredential(ctx, 'stripe');
    if (!credential || !order.providerPaymentId) {
      throw new BlockedError('provider_unavailable', 'Stripe is not connected for this workspace, so the refund cannot be sent.');
    }
    try {
      await stripeClient(credential.secret).refunds.create(
        {
          payment_intent: order.providerPaymentId,
          amount: input.amountMinor,
          ...(input.reason ? { reason: input.reason } : {}),
          metadata: { order_id: order.id, order_number: order.number },
        },
        { idempotencyKey: `refund:${key}` },
      );
    } catch (error) {
      throw mapStripeError(error, { mutating: true });
    }
  }
  await logActivity(ctx, {
    workflow: 'commerce',
    action: 'refund.requested',
    summary: `${ctx.actor.name} refunded ${formatMoney(input.amountMinor, order.currency)} of order ${order.number} through ${order.provider === 'mock' ? 'the test provider' : 'Stripe'}.`,
    subjectType: 'order',
    subjectId: order.id,
    orderId: order.id,
    productId: order.productId,
    detail: { amountMinor: input.amountMinor, provider: order.provider },
  });
  return reconcileOrder(ctx, order.id);
}
