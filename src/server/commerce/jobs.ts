/** Job handlers owned by the commerce domain. Called once at boot by src/server/register.ts. */
import { eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { paymentEvents } from '@/db/schema';
import { errorMessage, isAppError } from '@/lib/errors';
import { registerJobHandler, registerSystemJobHandler, systemCtx } from '@/server/core';
import { EmailError } from '@/server/providers/email';
import { sendDeliveryEmail } from './delivery';
import { importSellerFeed, parseSellerFeedCsv, type FeedRecordInput } from './feed';
import { watchOrderFeed } from './feed-watch';
import { processPaymentEvent, reconcileOrder } from './reconcile';

function stringField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}

export function registerCommerceJobs(): void {
  // Queued by the webhook intake in the same transaction that stored the event. A system job:
  // the event is stored before its workspace is trusted; the handler continues in that one.
  registerSystemJobHandler('payment.process_event', async (job, run) => {
    const eventId = stringField(job.payload, 'eventId');
    if (!eventId) return { status: 'failed', error: 'The job names no payment event.' };
    const [event] = await withSystem((tx) =>
      tx.select({ id: paymentEvents.id, workspaceId: paymentEvents.workspaceId }).from(paymentEvents).where(eq(paymentEvents.id, eventId)).limit(1),
    );
    if (!event) return { status: 'failed', error: 'The payment event no longer exists.' };
    if (!event.workspaceId) return { status: 'succeeded', result: { status: 'unmatched' } };
    const ctx = await systemCtx(event.workspaceId, { actorType: 'webhook', now: run.now });
    const outcome = await processPaymentEvent(ctx, event.id);
    if (outcome.status === 'failed') return { status: 'failed', error: outcome.result?.rejected?.message ?? 'The payment did not match its order.' };
    return { status: 'succeeded', result: { status: outcome.status, orderStatus: outcome.result?.status ?? null } };
  });

  registerJobHandler('order.reconcile', async (job, run) => {
    const orderId = stringField(job.payload, 'orderId');
    if (!orderId) return { status: 'failed', error: 'The job names no order.' };
    const result = await reconcileOrder(run.ctx, orderId);
    return { status: 'succeeded', result: { status: result.status, changed: result.changed } };
  });

  registerJobHandler('delivery.send', async (job, run) => {
    const deliveryId = stringField(job.payload, 'deliveryId');
    if (!deliveryId) return { status: 'failed', error: 'The job names no delivery.' };
    try {
      const sent = await sendDeliveryEmail(run.ctx, deliveryId, { signal: run.signal });
      return { status: 'succeeded', result: sent };
    } catch (error) {
      if (error instanceof EmailError && !error.retryable) return { status: 'failed', error: error.message };
      return { status: 'retry', error: isAppError(error) ? error.message : errorMessage(error).slice(0, 200) };
    }
  });

  registerJobHandler('feed.import', async (job, run) => {
    const productId = stringField(job.payload, 'productId');
    if (!productId) return { status: 'failed', error: 'The job names no product.' };
    const csv = typeof job.payload.csv === 'string' ? job.payload.csv : null;
    let records: FeedRecordInput[];
    let skipped = 0;
    if (csv !== null) {
      const parsed = parseSellerFeedCsv(csv, run.ctx.workspace.settings.currency);
      records = parsed.records;
      skipped = parsed.errors.length;
    } else if (Array.isArray(job.payload.records)) {
      records = (job.payload.records as Record<string, unknown>[]).map((r) => ({
        ...(r as object),
        occurredAt: new Date(String(r.occurredAt)),
      })) as FeedRecordInput[];
    } else {
      return { status: 'failed', error: 'The job carries no report.' };
    }
    const result = await importSellerFeed(run.ctx, {
      productId,
      records,
      source: 'job',
      connectedAccountId: stringField(job.payload, 'connectedAccountId'),
    });
    return { status: 'succeeded', result: { created: result.created, updated: result.updated, unchanged: result.unchanged, skipped } };
  });

  registerJobHandler('feed.watch', async (_job, run) => {
    const health = await watchOrderFeed(run.ctx);
    return { status: 'succeeded', result: { status: health.status } };
  });
}
