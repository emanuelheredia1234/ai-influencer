/**
 * Payment webhook intake (REQUIREMENTS O2, O6, O7; ARCHITECTURE §11).
 *
 * verify the signature on the raw body → persist the event (unique on provider + event id;
 * a redelivery only counts) → queue `payment.process_event` in the same transaction →
 * acknowledge. Nothing in the body is trusted before the signature checks out, and the body
 * is never applied as state: processing only triggers a reconciliation against the provider.
 *
 * An event whose order (or workspace) is unknown is still stored, flagged `unmatched`, and
 * acknowledged; it is adopted when its order is reconciled.
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { orders, paymentEvents, workspaces } from '@/db/schema';
import { newId } from '@/lib/ids';
import { enqueueJob, systemCtx, upsertAttention } from '@/server/core';
import { resolveCredential } from '@/server/providers/credentials';
import {
  PaymentWebhookError,
  stripeKeyMode,
  verifyMockPaymentEvent,
  verifyStripeEvent,
  type HeaderSource,
  type VerifiedPaymentEvent,
} from '@/server/providers/payments';
import { assertOutsideScope } from './shared';

export interface IngestOptions {
  /** Workspace named by the endpoint (`?workspace=<id>`), whose own Stripe secret verifies the event. */
  workspaceHint?: string | null;
  /** Clock for the signature tolerance and the stored times. Default: wall time. */
  now?: Date;
}

export interface IngestResult {
  status: 'accepted' | 'duplicate' | 'unmatched';
  eventId: string;
  providerEventId: string;
  workspaceId: string | null;
  orderId: string | null;
  deliveries: number;
}

const WS_RE = /^ws_[a-z2-7]{16}$/;

async function verifyStripe(
  rawBody: string,
  headers: HeaderSource,
  opts: IngestOptions,
): Promise<{ event: VerifiedPaymentEvent; signer: string | null }> {
  let secrets: (string | null | undefined)[] = [process.env.STRIPE_WEBHOOK_SECRET?.trim()];
  let key = process.env.STRIPE_SECRET_KEY?.trim() ?? null;
  let signer: string | null = null;
  if (opts.workspaceHint && WS_RE.test(opts.workspaceHint)) {
    const exists = await withSystem((tx) =>
      tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, opts.workspaceHint!)).limit(1),
    );
    if (exists[0]) {
      const ctx = await systemCtx(exists[0].id, { actorType: 'webhook' });
      const webhook = await resolveCredential(ctx, 'stripe_webhook');
      const stripeKey = await resolveCredential(ctx, 'stripe');
      secrets = [webhook?.secret];
      key = stripeKey?.secret ?? null;
      signer = exists[0].id;
    }
  }
  const event = verifyStripeEvent(rawBody, headers, {
    secrets,
    expectLivemode: stripeKeyMode(key) === 'live',
    ...(opts.now ? { nowMs: opts.now.getTime() } : {}),
  });
  return { event, signer };
}

/** The largest payment event body accepted (routes stop reading the stream past it). */
export const MAX_PAYMENT_EVENT_BYTES = 512 * 1024;

/**
 * Verify, persist and queue one provider event. Throws `PaymentWebhookError` when the event
 * cannot be trusted (answer 400). Must be called outside any database scope.
 */
export async function ingestPaymentEvent(
  provider: 'stripe' | 'mock',
  rawBody: string,
  headers: HeaderSource,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  assertOutsideScope('ingestPaymentEvent');
  if (rawBody.length > MAX_PAYMENT_EVENT_BYTES) throw new PaymentWebhookError('malformed', 'The event body is too large.');
  // 1. Signature first, on the exact raw body.
  const verified = provider === 'mock' ? { event: verifyMockPaymentEvent(rawBody, headers), signer: null } : await verifyStripe(rawBody, headers, opts);
  const event = verified.event;
  // Which workspace the event is bound to: the mock signs its workspace into the body; a Stripe
  // event verified with one workspace's own secret belongs to that workspace only. Null: the
  // deployment's own secret verified it.
  const signedWorkspace =
    provider === 'mock' ? String((event.payload as { workspace_id?: unknown }).workspace_id ?? '') || null : verified.signer;
  const now = opts.now ?? new Date();

  // 2. Persist (insert-or-count) and queue processing in one transaction.
  const result = await withSystem(async (tx) => {
    const refs = event.refs;
    const matchers = [];
    if (refs.orderId) matchers.push(eq(orders.id, refs.orderId));
    if (refs.sessionId) matchers.push(eq(orders.providerSessionId, refs.sessionId));
    if (refs.paymentIntentId) matchers.push(eq(orders.providerPaymentId, refs.paymentIntentId));
    let match: { id: string; workspaceId: string; providerSessionId: string | null } | null = null;
    if (matchers.length > 0) {
      const candidates = await tx
        .select({ id: orders.id, workspaceId: orders.workspaceId, providerSessionId: orders.providerSessionId })
        .from(orders)
        .where(and(eq(orders.provider, provider), or(...matchers)))
        .limit(5);
      match =
        candidates.find(
          (c) =>
            (!signedWorkspace || c.workspaceId === signedWorkspace) &&
            (!refs.sessionId || !c.providerSessionId || c.providerSessionId === refs.sessionId),
        ) ?? null;
    }
    const workspaceId = match?.workspaceId ?? null;

    const [inserted] = await tx
      .insert(paymentEvents)
      .values({
        id: newId('paymentEvent'),
        workspaceId,
        provider,
        providerAccount: null,
        signedWorkspaceId: signedWorkspace,
        providerEventId: event.providerEventId,
        type: event.type,
        livemode: event.livemode,
        payload: event.payload,
        signatureVerified: true,
        status: match ? 'received' : 'unmatched',
        deliveries: 1,
        // The candidate order is remembered even when unmatched, so it can be adopted later.
        orderId: match?.id ?? refs.orderId ?? null,
        error: match ? null : 'No order in a known workspace matches this event yet.',
        receivedAt: now,
      })
      .onConflictDoNothing({ target: [paymentEvents.provider, paymentEvents.providerEventId] })
      .returning();

    let row = inserted;
    let duplicate = false;
    if (!row) {
      duplicate = true;
      // A redelivery (or the same event signed again): count it; adopt it if it now matches and
      // the stored copy may belong to that workspace (it was signed by it or by the deployment).
      const [stored] = await tx
        .select({ signedWorkspaceId: paymentEvents.signedWorkspaceId })
        .from(paymentEvents)
        .where(and(eq(paymentEvents.provider, provider), eq(paymentEvents.providerEventId, event.providerEventId)))
        .for('update')
        .limit(1);
      const adoptable = match && stored && (stored.signedWorkspaceId === null || stored.signedWorkspaceId === match.workspaceId);
      const [updated] = await tx
        .update(paymentEvents)
        .set({
          deliveries: sql`${paymentEvents.deliveries} + 1`,
          ...(match && adoptable
            ? {
                workspaceId: sql`coalesce(${paymentEvents.workspaceId}, ${match.workspaceId})`,
                orderId: sql`coalesce(${paymentEvents.orderId}, ${match.id})`,
                status: sql`case when ${paymentEvents.status} = 'unmatched' then 'received' else ${paymentEvents.status} end`,
              }
            : {}),
        })
        .where(and(eq(paymentEvents.provider, provider), eq(paymentEvents.providerEventId, event.providerEventId)))
        .returning();
      row = updated;
    }
    if (!row) throw new Error('The payment event could not be stored.');

    if (row.workspaceId && row.status !== 'unmatched') {
      await enqueueJob(
        null,
        {
          type: 'payment.process_event',
          taskKey: `payment.process_event:${row.id}`,
          payload: { eventId: row.id },
          maxAttempts: 8,
          subject: { type: 'payment_event', id: row.id },
        },
        { now },
      );
    }
    return {
      status: (row.status === 'unmatched' ? 'unmatched' : duplicate ? 'duplicate' : 'accepted') as IngestResult['status'],
      eventId: row.id,
      providerEventId: row.providerEventId,
      workspaceId: row.workspaceId,
      orderId: row.workspaceId ? row.orderId : null,
      deliveries: row.deliveries,
    };
  });

  // 3. Flag an unmatched event in the workspace that signed it (mock), when there is one.
  if (result.status === 'unmatched') {
    const flagged = signedWorkspace && WS_RE.test(signedWorkspace) ? signedWorkspace : null;
    if (flagged) {
      try {
        const ctx = await systemCtx(flagged, { actorType: 'webhook', ...(opts.now ? { now: () => opts.now! } : {}) });
        await upsertAttention(ctx, {
          kind: 'review',
          code: 'payment_event_unmatched',
          title: 'A payment event matched no order',
          body: `Event ${event.type} (${event.providerEventId}) was verified and stored, but no order of this workspace matches it yet. It is applied when its order is reconciled.`,
          actionLabel: 'Open orders',
          actionHref: '/app/orders',
          dedupeKey: `payment_event_unmatched:${result.eventId}`,
          subjectType: 'payment_event',
          subjectId: result.eventId,
        });
      } catch {
        // The event is stored; the flag is a convenience.
      }
    } else {
      console.warn(`[commerce] stored unmatched ${provider} event ${event.providerEventId} (${event.type})`);
    }
  }
  return result;
}
