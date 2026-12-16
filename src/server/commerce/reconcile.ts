/**
 * Order reconciliation (REQUIREMENTS O2–O7; ARCHITECTURE §8 commerce).
 *
 * `reconcileOrder` reads the provider's current truth and converges the local order to it.
 * Events only trigger it, so duplicates and out-of-order deliveries cannot corrupt anything:
 *
 * - status `pending → awaiting_payment → paid`, or `failed` / `expired` / `cancelled`;
 *   `paid` is final, and `paidAt` is set once and never moved by a refund;
 * - amount, currency and mode are verified against the order before anything is granted;
 * - refunds are upserted by provider refund id; `refundedMinor` is the sum of succeeded
 *   refunds, so a later payment fact can never erase one (a refund seen before the payment
 *   proves the capture and is matched to its order here);
 * - disputes are tracked separately;
 * - the fee comes from the provider when known, else the workspace's assumed fee (modeled);
 * - on paid: exactly one entitlement and one initial delivery, ledger postings with dedupe
 *   keys, then attribution (which never blocks fulfilment).
 */
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { withSystem, type Tx } from '@/db/client';
import { deliveries, disputes, entitlements, ledgerEntries, orders, paymentEvents, refunds } from '@/db/schema';
import { hashToken, signPayload } from '@/lib/crypto';
import { errorMessage, NotFoundError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import { MINUTE } from '@/lib/time';
import { assertCanWrite, enqueueJob, logActivity, resolveAttention, upsertAttention, type Ctx } from '@/server/core';
import type { ProviderPaymentState } from '@/server/providers/payments';
import { attributeOrder, makeSessionRef } from '@/server/traffic';
import { readProduct } from './external-reads';
import { scheduleFeedWatch } from './feed-watch';
import { postLedger } from './ledger-post';
import { assertOutsideScope, countsAsRevenue, providerForOrder, safeErrorText, withholdsTestDelivery, type Order, type OrderStatus } from './shared';

export const DOWNLOAD_PURPOSE = 'commerce.download';

export interface ReconcileResult {
  orderId: string;
  number: string;
  status: OrderStatus;
  /** True when anything about the order changed. */
  changed: boolean;
  /** Set when the provider's payment did not match the order and nothing was granted. */
  rejected: { code: 'amount_mismatch' | 'currency_mismatch' | 'mode_mismatch'; message: string } | null;
  refundedMinor: number;
}

const CLOSED_DISPUTE = new Set(['won', 'warning_closed', 'prevented']);

/** Deterministic, signed download token of one delivery (single workspace, carries its expiry). */
export function downloadTokenOf(delivery: { id: string; workspaceId: string; expiresAt: Date }): string {
  return signPayload(DOWNLOAD_PURPOSE, { d: delivery.id, w: delivery.workspaceId }, delivery.expiresAt);
}

function targetStatus(order: Order, state: ProviderPaymentState): OrderStatus {
  if (order.status === 'paid') return 'paid';
  switch (state.status) {
    case 'paid':
      return 'paid';
    case 'processing':
      return 'awaiting_payment';
    case 'failed':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    default:
      return order.providerSessionId ? (order.status === 'failed' ? 'failed' : 'awaiting_payment') : 'pending';
  }
}

function mismatchOf(order: Order, state: ProviderPaymentState): ReconcileResult['rejected'] {
  const reportsMoney = state.status === 'paid' || state.status === 'processing' || state.amountMinor > 0;
  if (!reportsMoney) return null;
  if (state.currency.toUpperCase() !== order.currency.toUpperCase()) {
    return {
      code: 'currency_mismatch',
      message: `The provider reports ${state.currency.toUpperCase()}, but order ${order.number} was priced in ${order.currency}.`,
    };
  }
  if (state.amountMinor !== order.amountMinor) {
    return {
      code: 'amount_mismatch',
      message: `The provider reports ${formatMoney(state.amountMinor, state.currency)}, but order ${order.number} is ${formatMoney(order.amountMinor, order.currency)}.`,
    };
  }
  if (state.livemode === order.isTest) {
    return {
      code: 'mode_mismatch',
      message: `The payment for order ${order.number} was made in ${state.livemode ? 'live' : 'test'} mode, but the order is a ${order.isTest ? 'test' : 'live'} order.`,
    };
  }
  return null;
}

/**
 * Adopt events that were stored before their order could be matched (REQUIREMENTS O7). Only
 * events verified by the deployment's secret or by this workspace's own secret qualify: an
 * event signed with another workspace's secret never enters this workspace's history.
 */
async function adoptUnmatchedEvents(order: Order, now: Date): Promise<number> {
  const adopted = await withSystem((tx) =>
    tx
      .update(paymentEvents)
      .set({ workspaceId: order.workspaceId, status: 'processed', processedAt: now, error: null })
      .where(
        and(
          eq(paymentEvents.status, 'unmatched'),
          eq(paymentEvents.orderId, order.id),
          eq(paymentEvents.provider, order.provider),
          or(isNull(paymentEvents.signedWorkspaceId), eq(paymentEvents.signedWorkspaceId, order.workspaceId)),
        ),
      )
      .returning({ id: paymentEvents.id }),
  );
  return adopted.length;
}

/**
 * Converge one order to the provider's current state. Idempotent. Must be called outside any
 * database scope (it calls the provider). Public and read-only contexts cannot call it.
 */
export async function reconcileOrder(ctx: Ctx, orderId: string): Promise<ReconcileResult> {
  assertOutsideScope('reconcileOrder');
  assertCanWrite(ctx);
  const [order] = await ctx.db((tx) =>
    tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  if (!order) throw new NotFoundError('Order');

  const adopted = await adoptUnmatchedEvents(order, ctx.now());
  if (adopted > 0) {
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'payment_event.adopted',
      summary: `${adopted} stored payment event${adopted === 1 ? '' : 's'} matched to order ${order.number}.`,
      subjectType: 'order',
      subjectId: order.id,
      orderId: order.id,
    });
  }

  if (!order.providerSessionId && !order.providerPaymentId) {
    return { orderId: order.id, number: order.number, status: order.status, changed: false, rejected: null, refundedMinor: order.refundedMinor };
  }
  const provider = await providerForOrder(ctx, order);
  const state = await provider.fetchState({
    ...(order.providerSessionId ? { sessionId: order.providerSessionId } : {}),
    ...(order.providerPaymentId ? { paymentIntentId: order.providerPaymentId } : {}),
  });

  const result = await ctx.db((tx) => converge(tx, ctx, order.id, state));
  if (result.paid) await attributeAfterPayment(ctx, result.order);
  return result.outcome;
}

async function converge(
  tx: Tx,
  ctx: Ctx,
  orderId: string,
  state: ProviderPaymentState,
): Promise<{ outcome: ReconcileResult; paid: boolean; order: Order }> {
  const now = ctx.now();
  const [order] = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.workspaceId, ctx.workspaceId)))
    .for('update')
    .limit(1);
  if (!order) throw new NotFoundError('Order');
  const base = { orderId: order.id, number: order.number };

  // O2: verify amount, currency and account mode before anything is granted.
  const rejected = order.status === 'paid' ? null : mismatchOf(order, state);
  if (rejected) {
    if (order.failureReason !== rejected.code) {
      await tx
        .update(orders)
        .set({ failureReason: rejected.code, updatedAt: now })
        .where(and(eq(orders.id, order.id), eq(orders.workspaceId, ctx.workspaceId)));
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'payment.rejected',
        summary: `Payment for order ${order.number} was not accepted: ${rejected.message} Nothing was delivered.`,
        subjectType: 'order',
        subjectId: order.id,
        orderId: order.id,
        productId: order.productId,
        detail: { code: rejected.code, providerStatus: state.status, providerAmountMinor: state.amountMinor, providerCurrency: state.currency },
      });
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'payment_mismatch',
        title: `Order ${order.number}: payment does not match the order`,
        body: `${rejected.message} The order stays unpaid and nothing was delivered. Check the payment with the provider before refunding or fulfilling by hand.`,
        actionLabel: 'Inspect order',
        actionHref: `/app/orders/${order.id}`,
        dedupeKey: `payment_mismatch:${order.id}`,
        subjectType: 'order',
        subjectId: order.id,
        productId: order.productId,
      });
    }
    return { outcome: { ...base, status: order.status, changed: order.failureReason !== rejected.code, rejected, refundedMinor: order.refundedMinor }, paid: false, order };
  }

  const status = targetStatus(order, state);
  const becamePaid = status === 'paid' && order.status !== 'paid';
  const paidAt = status === 'paid' ? (order.paidAt ?? state.paidAt ?? now) : order.paidAt;

  // Fee: the provider's when it reports one (observed), else the assumed fee (modeled).
  let feeMinor = order.feeMinor;
  let feeLabel = order.feeLabel;
  if (status === 'paid') {
    if (state.feeMinor !== null) {
      feeMinor = state.feeMinor;
      feeLabel = 'observed';
    } else if (feeMinor === null) {
      feeMinor = Math.min(Math.max(0, ctx.workspace.settings.assumedFeeMinorPerOrder), order.amountMinor);
      feeLabel = 'modeled';
    }
  }

  // Refunds by provider refund id.
  const storedRefunds = await tx
    .select()
    .from(refunds)
    .where(and(eq(refunds.workspaceId, ctx.workspaceId), eq(refunds.orderId, order.id)));
  const refundById = new Map(storedRefunds.map((r) => [r.providerRefundId, r]));
  const refundNotes: string[] = [];
  for (const refund of state.refunds) {
    const seen = refundById.get(refund.providerRefundId);
    if (!seen) {
      const [row] = await tx
        .insert(refunds)
        .values({
          id: newId('refund'),
          workspaceId: ctx.workspaceId,
          orderId: order.id,
          provider: order.provider,
          providerRefundId: refund.providerRefundId,
          amountMinor: refund.amountMinor,
          currency: order.currency,
          status: refund.status,
          reason: refund.reason ?? null,
          providerCreatedAt: refund.createdAt,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [refunds.workspaceId, refunds.provider, refunds.providerRefundId] })
        .returning();
      if (row) {
        refundById.set(row.providerRefundId, row);
        refundNotes.push(`refund ${refund.providerRefundId} of ${formatMoney(refund.amountMinor, order.currency)} (${refund.status})`);
      } else {
        // The id is already stored for another order of this workspace: never drop it silently.
        await flagProviderIdConflict(ctx, order, 'refund', refund.providerRefundId);
      }
    } else if (seen.status !== refund.status) {
      const [row] = await tx
        .update(refunds)
        .set({ status: refund.status, updatedAt: now })
        .where(and(eq(refunds.id, seen.id), eq(refunds.workspaceId, ctx.workspaceId)))
        .returning();
      if (row) refundById.set(row.providerRefundId, row);
      refundNotes.push(`refund ${refund.providerRefundId} is now ${refund.status}`);
    }
  }
  const succeeded = [...refundById.values()].filter((r) => r.status === 'succeeded');
  const refundedMinor = Math.min(
    order.amountMinor,
    succeeded.reduce((t, r) => t + r.amountMinor, 0),
  );

  // Disputes, separately.
  const storedDisputes = await tx
    .select()
    .from(disputes)
    .where(and(eq(disputes.workspaceId, ctx.workspaceId), eq(disputes.orderId, order.id)));
  const disputeById = new Map(storedDisputes.map((d) => [d.providerDisputeId, d]));
  const disputeNotes: string[] = [];
  for (const dispute of state.disputes) {
    const seen = disputeById.get(dispute.providerDisputeId);
    const closed = ['won', 'lost', 'warning_closed', 'prevented'].includes(dispute.status);
    if (!seen) {
      const [row] = await tx
        .insert(disputes)
        .values({
          id: newId('dispute'),
          workspaceId: ctx.workspaceId,
          orderId: order.id,
          provider: order.provider,
          providerDisputeId: dispute.providerDisputeId,
          amountMinor: dispute.amountMinor,
          currency: order.currency,
          status: dispute.status,
          reason: dispute.reason ?? null,
          openedAt: dispute.createdAt,
          closedAt: closed ? now : null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [disputes.workspaceId, disputes.provider, disputes.providerDisputeId] })
        .returning();
      if (row) {
        disputeById.set(row.providerDisputeId, row);
        disputeNotes.push(`dispute ${dispute.providerDisputeId} opened (${dispute.status})`);
      } else {
        await flagProviderIdConflict(ctx, order, 'dispute', dispute.providerDisputeId);
      }
    } else if (seen.status !== dispute.status) {
      const [row] = await tx
        .update(disputes)
        .set({ status: dispute.status, closedAt: closed ? (seen.closedAt ?? now) : null, updatedAt: now })
        .where(and(eq(disputes.id, seen.id), eq(disputes.workspaceId, ctx.workspaceId)))
        .returning();
      if (row) disputeById.set(row.providerDisputeId, row);
      disputeNotes.push(`dispute ${dispute.providerDisputeId} is now ${dispute.status}`);
    }
  }
  const disputed = [...disputeById.values()].some((d) => !CLOSED_DISPUTE.has(d.status));

  const patch = {
    status,
    paidAt,
    failedAt: status === 'failed' ? (order.failedAt ?? now) : order.failedAt,
    failureReason: status === 'failed' ? 'payment_declined' : status === 'paid' ? null : order.failureReason,
    providerPaymentId: state.paymentIntentId ?? order.providerPaymentId,
    providerChargeId: state.chargeId ?? order.providerChargeId,
    customerEmail: order.customerEmail ?? state.customerEmail ?? null,
    feeMinor,
    feeLabel,
    refundedMinor,
    disputed,
  };
  const changed =
    patch.status !== order.status ||
    patch.paidAt?.getTime() !== order.paidAt?.getTime() ||
    patch.failureReason !== order.failureReason ||
    patch.providerPaymentId !== order.providerPaymentId ||
    patch.providerChargeId !== order.providerChargeId ||
    patch.customerEmail !== order.customerEmail ||
    patch.feeMinor !== order.feeMinor ||
    patch.feeLabel !== order.feeLabel ||
    patch.refundedMinor !== order.refundedMinor ||
    patch.disputed !== order.disputed;
  let current: Order = order;
  if (changed) {
    const [updated] = await tx
      .update(orders)
      .set({ ...patch, updatedAt: now })
      .where(and(eq(orders.id, order.id), eq(orders.workspaceId, ctx.workspaceId)))
      .returning();
    current = updated!;
  }

  const log = (action: string, summary: string, detail: Record<string, unknown> = {}) =>
    logActivity(ctx, {
      workflow: 'commerce',
      action,
      summary,
      subjectType: 'order',
      subjectId: order.id,
      orderId: order.id,
      productId: order.productId,
      campaignId: order.campaignId,
      detail,
    });

  if (status !== order.status) {
    const text: Record<OrderStatus, string> = {
      paid: `Order ${order.number} is paid: ${formatMoney(order.amountMinor, order.currency)} verified with the provider.`,
      awaiting_payment: `Order ${order.number} is waiting for the payment to complete.`,
      failed: `Payment for order ${order.number} was declined. Nothing was delivered; the buyer can try again.`,
      expired: `The checkout for order ${order.number} expired without a payment.`,
      cancelled: `The checkout for order ${order.number} was cancelled.`,
      pending: `Order ${order.number} is pending.`,
    };
    await log(`order.${status}`, text[status], { from: order.status, to: status, providerStatus: state.status });
  }
  if (refundNotes.length > 0) {
    await log('refund.recorded', `Order ${order.number}: ${refundNotes.join('; ')}. Refunded in total ${formatMoney(refundedMinor, order.currency)}; net ${formatMoney(order.amountMinor - refundedMinor, order.currency)}.`, {
      refundedMinor,
    });
  }
  if (disputeNotes.length > 0) await log('dispute.recorded', `Order ${order.number}: ${disputeNotes.join('; ')}.`);
  if (status === 'paid' && order.feeLabel !== feeLabel && feeLabel === 'observed') {
    await log('order.fee_observed', `The provider reported the processing fee for order ${order.number}: ${formatMoney(feeMinor ?? 0, order.currency)}.`);
  }
  if (order.status !== 'failed' && status === 'failed') {
    await upsertAttention(ctx, {
      kind: 'info',
      code: 'payment_failed',
      title: `Order ${order.number}: payment declined`,
      body: 'The buyer’s payment was declined. Nothing was delivered. The checkout stays open so they can try again.',
      actionLabel: 'Inspect order',
      actionHref: `/app/orders/${order.id}`,
      dedupeKey: `payment_failed:${order.id}`,
      subjectType: 'order',
      subjectId: order.id,
    });
  }
  if (status === 'paid') await resolveAttention(ctx, `payment_failed:${order.id}`);

  if (status === 'paid') {
    await fulfil(tx, ctx, current, becamePaid);
    await postOrderLedger(tx, ctx, current, [...refundById.values()], [...disputeById.values()]);
    if (becamePaid && !countsAsRevenue(current)) {
      await log(
        'order.test_payment',
        `Order ${order.number} was paid in test mode: no money moved, so it is left out of sales and the monthly ledger.`,
        { isTest: true },
      );
    }
    if (becamePaid) await scheduleFeedWatch(ctx);
  }
  return {
    outcome: { ...base, status, changed: changed || refundNotes.length > 0 || disputeNotes.length > 0, rejected: null, refundedMinor },
    paid: status === 'paid',
    order: current,
  };
}

/**
 * A provider refund or dispute id that this workspace already stored for a different order.
 * The provider says it belongs to this order too, so the books cannot be trusted until a person
 * checks: hold it visibly instead of skipping it.
 */
async function flagProviderIdConflict(ctx: Ctx, order: Order, kind: 'refund' | 'dispute', providerId: string): Promise<void> {
  await logActivity(ctx, {
    workflow: 'commerce',
    action: `${kind}.conflict`,
    summary: `Order ${order.number}: the provider reports ${kind} ${providerId}, but that id is already recorded on another order. It was not applied twice.`,
    subjectType: 'order',
    subjectId: order.id,
    orderId: order.id,
    productId: order.productId,
    detail: { kind, providerId },
  });
  await upsertAttention(ctx, {
    kind: 'held',
    code: `${kind}_id_conflict`,
    title: `Order ${order.number}: ${kind} ${providerId} is recorded on another order`,
    body: `The payment provider reports ${kind} ${providerId} on this order, but the same id is already stored on a different order. Check both orders with the provider before relying on the totals.`,
    actionLabel: 'Inspect order',
    actionHref: `/app/orders/${order.id}`,
    dedupeKey: `${kind}_id_conflict:${order.id}:${providerId}`,
    subjectType: 'order',
    subjectId: order.id,
    productId: order.productId,
  });
}

/** One entitlement per order and offer version, one initial delivery, one delivery job. */
async function fulfil(tx: Tx, ctx: Ctx, order: Order, becamePaid: boolean): Promise<void> {
  const now = ctx.now();
  if (withholdsTestDelivery(order, ctx.workspace)) {
    // A test card moved no money: no access, no download link, no delivery email.
    if (becamePaid) {
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'delivery.withheld_test_payment',
        summary: `Order ${order.number} was paid in Stripe test mode by someone who is not a member of this studio: the file was not delivered.`,
        subjectType: 'order',
        subjectId: order.id,
        orderId: order.id,
        productId: order.productId,
      });
    }
    return;
  }
  const product = await readProduct(tx, ctx.workspaceId, order.productId);
  const [created] = await tx
    .insert(entitlements)
    .values({
      id: newId('entitlement'),
      workspaceId: ctx.workspaceId,
      orderId: order.id,
      productId: order.productId,
      offerVersionId: order.offerVersionId,
      assetId: product?.deliverableAssetId ?? null,
      status: 'active',
      createdAt: now,
    })
    .onConflictDoNothing({ target: [entitlements.orderId, entitlements.offerVersionId] })
    .returning();
  const [entitlement] = created
    ? [created]
    : await tx
        .select()
        .from(entitlements)
        .where(and(eq(entitlements.workspaceId, ctx.workspaceId), eq(entitlements.orderId, order.id), eq(entitlements.offerVersionId, order.offerVersionId)))
        .limit(1);
  if (!entitlement) throw new Error('The entitlement could not be stored.');
  if (created) {
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'entitlement.granted',
      summary: `Access granted for order ${order.number}${product ? ` to ${product.name}` : ''}.`,
      subjectType: 'entitlement',
      subjectId: entitlement.id,
      orderId: order.id,
      productId: order.productId,
      detail: { offerVersionId: order.offerVersionId, hasFile: Boolean(entitlement.assetId) },
    });
    if (!entitlement.assetId) {
      await upsertAttention(ctx, {
        kind: 'held',
        code: 'delivery_file_missing',
        title: `Order ${order.number} is paid but the product has no file to deliver`,
        body: 'Attach the paid file to the product. The buyer’s order page offers the download as soon as it is there.',
        actionLabel: 'Open product',
        actionHref: `/app/products/${order.productId}`,
        dedupeKey: `delivery_file_missing:${order.productId}`,
        subjectType: 'product',
        subjectId: order.productId,
        productId: order.productId,
      });
    }
  }
  if (!becamePaid && !created) return;

  const ttlMinutes = Math.max(1, ctx.workspace.settings.downloadLinkTtlMinutes || 60);
  const deliveryId = newId('delivery');
  const expiresAt = new Date(now.getTime() + ttlMinutes * MINUTE);
  const [delivery] = await tx
    .insert(deliveries)
    .values({
      id: deliveryId,
      workspaceId: ctx.workspaceId,
      entitlementId: entitlement.id,
      orderId: order.id,
      kind: 'initial',
      channel: 'email',
      tokenHash: hashToken(downloadTokenOf({ id: deliveryId, workspaceId: ctx.workspaceId, expiresAt })),
      expiresAt,
      issuedBy: 'system',
      issuedAt: now,
    })
    .onConflictDoNothing()
    .returning();
  if (!delivery) return;
  await logActivity(ctx, {
    workflow: 'commerce',
    action: 'delivery.created',
    summary: `Delivery prepared for order ${order.number}: the buyer gets the order page link, with a download link valid ${ttlMinutes} minutes at a time.`,
    subjectType: 'delivery',
    subjectId: delivery.id,
    orderId: order.id,
    productId: order.productId,
    detail: { kind: 'initial', channel: 'email' },
  });
  await enqueueJob(ctx, {
    type: 'delivery.send',
    taskKey: `delivery.send:${delivery.id}`,
    payload: { deliveryId: delivery.id },
    maxAttempts: 6,
    subject: { type: 'order', id: order.id },
  });
}

async function postOrderLedger(
  tx: Tx,
  ctx: Ctx,
  order: Order,
  refundRows: (typeof refunds.$inferSelect)[],
  disputeRows: (typeof disputes.$inferSelect)[],
): Promise<void> {
  const paidAt = order.paidAt ?? ctx.now();
  const common = { orderId: order.id, productId: order.productId, campaignId: order.campaignId, creativeId: order.creativeId, isDemo: order.isDemo };
  const posted: string[] = [];
  if (
    await postLedger(tx, ctx, {
      ...common,
      kind: 'sale',
      amountMinor: order.amountMinor,
      currency: order.currency,
      occurredAt: paidAt,
      label: 'observed',
      dedupeKey: `sale:${order.id}`,
      memo: `Sale ${order.number}`,
    })
  )
    posted.push(`sale ${formatMoney(order.amountMinor, order.currency)}`);
  if (order.feeMinor !== null) {
    if (
      await postLedger(
        tx,
        ctx,
        {
          ...common,
          kind: 'processing_fee',
          amountMinor: -order.feeMinor,
          currency: order.currency,
          occurredAt: paidAt,
          label: order.feeLabel,
          dedupeKey: `fee:${order.id}`,
          memo: `Processing fee ${order.number}${order.feeLabel === 'modeled' ? ' (assumed until the provider reports it)' : ''}`,
        },
        { update: true },
      )
    )
      posted.push(`fee −${formatMoney(order.feeMinor, order.currency)} (${order.feeLabel})`);
  }
  for (const refund of refundRows) {
    if (refund.status === 'succeeded' || refund.status === 'failed' || refund.status === 'canceled') {
      // A refund is posted once it succeeds; if it later fails, the reversal is posted too.
      const wasPosted = refund.status === 'succeeded' ? true : await hasEntry(tx, ctx, `refund:${refund.providerRefundId}`);
      if (refund.status === 'succeeded' || wasPosted) {
        if (
          await postLedger(tx, ctx, {
            ...common,
            kind: 'refund',
            amountMinor: -refund.amountMinor,
            currency: order.currency,
            occurredAt: refund.providerCreatedAt ?? ctx.now(),
            label: 'observed',
            refundId: refund.id,
            dedupeKey: `refund:${refund.providerRefundId}`,
            memo: `Refund ${refund.providerRefundId} on ${order.number}`,
          })
        )
          posted.push(`refund −${formatMoney(refund.amountMinor, order.currency)}`);
      }
      if (refund.status !== 'succeeded' && wasPosted) {
        await postLedger(tx, ctx, {
          ...common,
          kind: 'adjustment',
          amountMinor: refund.amountMinor,
          currency: order.currency,
          occurredAt: ctx.now(),
          label: 'observed',
          refundId: refund.id,
          dedupeKey: `refund_reversed:${refund.providerRefundId}`,
          memo: `Refund ${refund.providerRefundId} on ${order.number} did not complete (${refund.status})`,
        });
      }
    }
  }
  for (const dispute of disputeRows) {
    if (dispute.status === 'lost') {
      await postLedger(tx, ctx, {
        ...common,
        kind: 'dispute',
        amountMinor: -dispute.amountMinor,
        currency: order.currency,
        occurredAt: dispute.closedAt ?? ctx.now(),
        label: 'observed',
        dedupeKey: `dispute:${dispute.providerDisputeId}`,
        memo: `Dispute ${dispute.providerDisputeId} on ${order.number} lost`,
      });
    }
  }
  if (posted.length > 0) {
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'ledger.posted',
      summary: `Ledger for order ${order.number}: ${posted.join(', ')}.`,
      subjectType: 'order',
      subjectId: order.id,
      orderId: order.id,
      productId: order.productId,
    });
  }
}

async function hasEntry(tx: Tx, ctx: Ctx, dedupeKey: string): Promise<boolean> {
  const rows = await tx
    .select({ id: ledgerEntries.id })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.dedupeKey, dedupeKey)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Marketing credit, after the payment is recorded. Attribution is analytics: a failure here is
 * logged and retried on the next reconciliation, and never holds back fulfilment (F3, O8).
 */
async function attributeAfterPayment(ctx: Ctx, order: Order): Promise<void> {
  try {
    const sessionRef = order.sessionId && order.landingPageVersionId ? makeSessionRef(order.sessionId, order.landingPageVersionId) : null;
    const attribution = await attributeOrder(ctx, { orderId: order.id, sessionRef, paidAt: order.paidAt ?? ctx.now(), includeTestClicks: order.isTest });
    if (attribution.campaignId || attribution.creativeId || attribution.presenterId) {
      await ctx.db((tx) =>
        tx
          .update(ledgerEntries)
          .set({
            campaignId: sql`coalesce(${ledgerEntries.campaignId}, ${attribution.campaignId})`,
            creativeId: sql`coalesce(${ledgerEntries.creativeId}, ${attribution.creativeId})`,
            presenterId: sql`coalesce(${ledgerEntries.presenterId}, ${attribution.presenterId})`,
          })
          .where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.orderId, order.id))),
      );
    }
  } catch (error) {
    console.warn(`[commerce] attribution for order ${order.id} will be retried:`, errorMessage(error).slice(0, 200));
  }
}

/** The newest payment event of an order (for the order list). */
export async function lastEventAt(tx: Tx, workspaceId: string, orderId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: paymentEvents.receivedAt })
    .from(paymentEvents)
    .where(and(eq(paymentEvents.workspaceId, workspaceId), eq(paymentEvents.orderId, orderId)))
    .orderBy(desc(paymentEvents.receivedAt))
    .limit(1);
  return row?.at ?? null;
}

/**
 * Process one stored payment event: reconcile its order and record the outcome on the event.
 * Returns `retry` semantics through a thrown error; a rejected payment is final.
 */
export async function processPaymentEvent(ctx: Ctx, eventId: string): Promise<{ status: 'processed' | 'unmatched' | 'failed'; result?: ReconcileResult }> {
  const [event] = await ctx.db((tx) =>
    tx
      .select()
      .from(paymentEvents)
      .where(and(eq(paymentEvents.id, eventId), eq(paymentEvents.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  if (!event) throw new NotFoundError('Payment event');
  const mark = (values: Partial<typeof paymentEvents.$inferInsert>) =>
    ctx.db((tx) =>
      tx
        .update(paymentEvents)
        .set({ attempts: sql`${paymentEvents.attempts} + 1`, ...values })
        .where(and(eq(paymentEvents.id, event.id), eq(paymentEvents.workspaceId, ctx.workspaceId))),
    );
  if (!event.orderId) {
    await mark({ status: 'unmatched', error: 'The event names no order.' });
    return { status: 'unmatched' };
  }
  let result: ReconcileResult;
  try {
    result = await reconcileOrder(ctx, event.orderId);
  } catch (error) {
    await mark({ status: 'failed', error: safeErrorText(error) });
    throw error;
  }
  if (result.rejected) {
    await mark({ status: 'failed', error: result.rejected.message, processedAt: ctx.now() });
    return { status: 'failed', result };
  }
  await mark({ status: 'processed', error: null, processedAt: ctx.now() });
  await logActivity(ctx, {
    workflow: 'commerce',
    action: 'payment_event.processed',
    summary: `Provider event ${event.type} processed for order ${result.number}${event.deliveries > 1 ? ` (delivered ${event.deliveries} times; repeats changed nothing)` : ''}${result.changed ? '' : '; nothing changed'}.`,
    subjectType: 'payment_event',
    subjectId: event.id,
    orderId: event.orderId,
    detail: { providerEventId: event.providerEventId, type: event.type, deliveries: event.deliveries, status: result.status },
  });
  return { status: 'processed', result };
}
