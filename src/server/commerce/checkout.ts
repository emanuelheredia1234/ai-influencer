/**
 * Checkout start (REQUIREMENTS O1, F3, W3).
 *
 * - The buyer sends only the landing page version they saw and, when they have one, the
 *   server-side session reference. Product, offer version, price and currency are resolved here.
 * - One local order per checkout intent: the intent key is derived from the session and the
 *   offer version within a time window, so a double submit (or a refresh) reuses the order.
 * - A paused workspace still sells: checkout is essential work.
 * - The provider checkout is created outside any transaction with an idempotency key per order,
 *   and its expiry is pinned on the order first, so a retry sends identical parameters.
 */
import { and, desc, eq, gt, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withSystem, type Tx } from '@/db/client';
import { orders } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { BlockedError, NotFoundError, ValidationError, isUniqueViolation } from '@/lib/errors';
import { newId, newSecretToken } from '@/lib/ids';
import { formatMoney } from '@/lib/money';
import { MINUTE } from '@/lib/time';
import { enqueueJob, logActivity, sampleClock, type Ctx } from '@/server/core';
import { getPaymentProvider } from '@/server/providers/payments';
import { recordServerEvent, resolveSessionRefIn, type ResolvedSession } from '@/server/traffic';
import { findWorkspaceOfLandingVersion, readCheckoutTarget, readClickLink } from './external-reads';
import { assertOutsideScope, baseUrlOf, formatOrderNumber, orderNumberPrefix, providerForOrder, type Order } from './shared';

/** A repeated submit within this window reuses the order of the first. */
export const INTENT_WINDOW_MS = 30 * MINUTE;
/** How long a hosted checkout stays open (Stripe accepts 30 minutes to 24 hours). */
export const CHECKOUT_TTL_MS = 60 * MINUTE;

const ID_RE = /^[a-z]{2,4}_[a-z2-7]{16}$/;

export const checkoutInputSchema = z.object({
  landingPageVersionId: z.string().regex(ID_RE, 'Unknown page version.'),
  sessionRef: z
    .string()
    .max(200)
    .nullish()
    .transform((v) => (v ? v : null)),
});

export type CheckoutInput = z.input<typeof checkoutInputSchema>;

export interface CheckoutStarted {
  orderId: string;
  orderNumber: string;
  /** Where to send the buyer (303): the provider's hosted checkout, or the order page when already paid. */
  redirectUrl: string;
  /** True when a previous submit of the same intent was reused. */
  reused: boolean;
}

/**
 * The workspace a landing page version belongs to, for the public checkout route. Crosses
 * workspaces by design; the caller continues in `publicCtx` of the returned workspace only.
 */
export async function resolveCheckoutWorkspace(landingPageVersionId: string): Promise<string | null> {
  if (!ID_RE.test(landingPageVersionId)) return null;
  return withSystem((tx) => findWorkspaceOfLandingVersion(tx, landingPageVersionId));
}

function intentKeyOf(sessionId: string | null, offerVersionId: string, now: Date): string {
  if (!sessionId) return `anon:${newSecretToken()}`;
  const window = Math.floor(now.getTime() / INTENT_WINDOW_MS);
  return `s:${sha256Hex(`${sessionId}|${offerVersionId}|${window}`).slice(0, 40)}`;
}

async function nextOrderNumber(tx: Tx, workspaceId: string, prefix: string): Promise<string> {
  const [row] = await tx
    .select({
      max: sql<number | null>`max(cast(substring(${orders.number} from '-([0-9]+)$') as integer))`,
    })
    .from(orders)
    .where(and(eq(orders.workspaceId, workspaceId), sql`${orders.number} like ${`${prefix}-%`}`));
  return formatOrderNumber(prefix, Number(row?.max ?? 0) + 1);
}

interface Resolved {
  target: NonNullable<Awaited<ReturnType<typeof readCheckoutTarget>>>;
  priceMinor: number;
  currency: string;
}

/** Everything that makes the offer unsellable right now, as a business stop. */
function assertSellable(target: Awaited<ReturnType<typeof readCheckoutTarget>>): Resolved {
  if (!target) throw new NotFoundError('Page version');
  const { version, page, offer, product } = target;
  if (!offer || !product) throw new NotFoundError('Offer');
  if (page.status === 'on_hold' || version.status === 'on_hold') {
    throw new BlockedError('held', 'This page is on hold while the seller reviews it. Checkout is not available.');
  }
  if (page.status !== 'published' || version.status === 'draft') {
    throw new BlockedError('not_approved', 'This page is not published, so checkout is not available.');
  }
  if (product.status === 'on_hold' || product.status === 'archived') {
    throw new BlockedError('held', 'This product is not on sale right now.');
  }
  if (offer.status === 'on_hold') throw new BlockedError('held', 'This offer is on hold while the seller reviews it.');
  if (offer.status !== 'approved') throw new BlockedError('not_approved', 'This offer has not been approved for sale.');
  if (offer.priceCopySuppressed) {
    throw new BlockedError('price_suppressed', 'The price is being confirmed by the seller. Checkout opens again once it is resolved.');
  }
  if (offer.priceMinor === null || !Number.isSafeInteger(offer.priceMinor) || offer.priceMinor <= 0) {
    throw new BlockedError('price_suppressed', 'This offer has no confirmed price yet.');
  }
  return { target, priceMinor: offer.priceMinor, currency: offer.currency.toUpperCase() };
}

/**
 * Start (or resume) a checkout for one landing page version. `ctx` is the public context of
 * the page's workspace. Must be called outside any database scope.
 */
export async function startCheckout(
  ctx: Ctx,
  rawInput: CheckoutInput,
  opts: {
    baseUrl?: string | null;
    /**
     * Who starts the checkout: the workspace of their signed-in studio session, if any. A member
     * of this workspace testing their own checkout gets the file for a test-mode payment.
     */
    viewer?: { workspaceId: string | null };
  } = {},
): Promise<CheckoutStarted> {
  assertOutsideScope('startCheckout');
  const input = checkoutInputSchema.parse(rawInput);
  const now = ctx.now();
  const base = baseUrlOf(opts.baseUrl);

  // Price, currency and version come from the server, never from the request.
  const resolved = await ctx.db(async (tx) => assertSellable(await readCheckoutTarget(tx, ctx.workspaceId, input.landingPageVersionId)));
  const { target } = resolved;
  const productName = target.product!.name;

  const session: ResolvedSession | null = input.sessionRef ? await resolveSessionRefIn(ctx, input.sessionRef) : null;
  // A reference from another page of this workspace is not this checkout's session.
  const usable = session && (session.landingPageId === null || session.landingPageId === target.page.id) ? session : null;
  const marketing =
    usable?.attributionPermitted && usable.clickId ? await ctx.db((tx) => readClickLink(tx, ctx.workspaceId, usable.clickId!)) : null;

  const provider = await getPaymentProvider(ctx);
  // A sample workspace's own orders are made by its seed. Once the sample is finished it is a
  // fixed record: a visitor's mock purchase on a sample page is a test (see countsAsRevenue).
  const sampleOrder = ctx.workspace.isDemo && (await sampleClock(ctx)) === null;
  const placedByMember = Boolean(opts.viewer?.workspaceId) && opts.viewer!.workspaceId === ctx.workspaceId;
  // A member's test and a visitor's checkout in the same browser session are separate orders.
  let intentKey = `${intentKeyOf(usable?.sessionId ?? null, target.offer!.id, now)}${placedByMember ? ':member' : ''}`;

  let order: Order | null = null;
  let reused = false;
  for (let attempt = 0; attempt < 4 && !order; attempt++) {
    const result = await createOrFindOrder(ctx, {
      intentKey,
      resolved,
      session: usable,
      marketing,
      providerId: provider.id,
      isTest: provider.isTest || ctx.workspace.isDemo,
      isDemo: sampleOrder,
      placedByMember,
      now,
    });
    if (result.order.status === 'expired' || result.order.status === 'cancelled') {
      // That intent ended without a payment; a new submit is a new intent.
      intentKey = `${intentKey}:after:${result.order.id}`;
      continue;
    }
    order = result.order;
    reused = !result.created;
    if (result.created) {
      // Analytics is optional: a failure here never blocks checkout (and nothing is recorded
      // without measurement consent; traffic decides).
      try {
        await recordServerEvent(ctx, {
          sessionRef: input.sessionRef,
          type: 'checkout_start',
          clientEventId: `co-${result.order.id}`,
        });
      } catch (error) {
        console.warn('[commerce] checkout_start event not recorded:', error instanceof Error ? error.name : 'error');
      }
    }
  }
  if (!order) throw new BlockedError('checkout_unavailable', 'Checkout could not be started. Try again in a moment.');

  if (order.status === 'paid') {
    return { orderId: order.id, orderNumber: order.number, redirectUrl: `${base}/order/${order.publicToken}`, reused: true };
  }
  if (order.checkoutUrl && order.providerSessionId) {
    return { orderId: order.id, orderNumber: order.number, redirectUrl: order.checkoutUrl, reused };
  }
  return openProviderCheckout(ctx, order, { base, productName, landingSlug: target.page.slug, reused });
}

async function createOrFindOrder(
  ctx: Ctx,
  input: {
    intentKey: string;
    resolved: Resolved;
    session: ResolvedSession | null;
    marketing: Awaited<ReturnType<typeof readClickLink>>;
    providerId: 'stripe' | 'mock';
    isTest: boolean;
    /** Part of the sample record (made while the sample workspace is seeded). */
    isDemo: boolean;
    placedByMember: boolean;
    now: Date;
  },
): Promise<{ order: Order; created: boolean }> {
  const { target, priceMinor, currency } = input.resolved;
  const mine = (key: string) => and(eq(orders.workspaceId, ctx.workspaceId), eq(orders.intentKey, key));
  try {
    return await ctx.db(async (tx) => {
      // One writer at a time per workspace: the intent lookup and the next number are decided
      // together, so a double submit finds the first order and numbers never collide.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`orders:${ctx.workspaceId}`}))`);
      const [existing] = await tx.select().from(orders).where(mine(input.intentKey)).limit(1);
      if (existing) return { order: existing, created: false };
      // The key buckets time, so a double submit can straddle two buckets: also reuse an open
      // order of the same session and offer started within the window.
      const sessionId = input.session?.sessionId ?? null;
      if (sessionId) {
        const [recent] = await tx
          .select()
          .from(orders)
          .where(
            and(
              eq(orders.workspaceId, ctx.workspaceId),
              eq(orders.sessionId, sessionId),
              eq(orders.offerVersionId, target.offer!.id),
              gt(orders.createdAt, new Date(input.now.getTime() - INTENT_WINDOW_MS)),
              notInArray(orders.status, ['expired', 'cancelled']),
            ),
          )
          .orderBy(desc(orders.createdAt))
          .limit(1);
        if (recent) return { order: recent, created: false };
      }

      const number = await nextOrderNumber(tx, ctx.workspaceId, orderNumberPrefix(target.product!.name));
      const permitted = input.session?.attributionPermitted ?? false;
      const [order] = await tx
        .insert(orders)
        .values({
          id: newId('order'),
          workspaceId: ctx.workspaceId,
          number,
          publicToken: newSecretToken(),
          intentKey: input.intentKey,
          productId: target.product!.id,
          offerVersionId: target.offer!.id,
          landingPageId: target.page.id,
          landingPageVersionId: target.version.id,
          amountMinor: priceMinor,
          currency,
          status: 'pending',
          provider: input.providerId,
          // The session is necessary (it carries the consent answer); marketing references
          // are kept only when the visitor permits measurement (REQUIREMENTS F3, O8).
          sessionId: input.session?.sessionId ?? null,
          consentState: input.session?.consent ?? 'unset',
          linkId: permitted ? (input.marketing?.linkId ?? null) : null,
          clickId: permitted ? (input.session?.clickId ?? null) : null,
          campaignId: permitted ? (input.marketing?.campaignId ?? null) : null,
          creativeId: permitted ? (input.marketing?.creativeId ?? null) : null,
          checkoutExpiresAt: new Date(input.now.getTime() + CHECKOUT_TTL_MS),
          isTest: input.isTest,
          isDemo: input.isDemo,
          placedByMember: input.placedByMember,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'checkout.started',
        summary: `Checkout started for order ${number}: ${target.product!.name}, ${formatMoney(priceMinor, currency)} (price resolved on the server).`,
        subjectType: 'order',
        subjectId: order!.id,
        orderId: order!.id,
        productId: target.product!.id,
        campaignId: permitted ? (input.marketing?.campaignId ?? null) : null,
        detail: {
          offerVersionId: target.offer!.id,
          landingPageVersionId: target.version.id,
          pageVersionLabel: target.version.label,
          amountMinor: priceMinor,
          currency,
          provider: input.providerId,
          consent: input.session?.consent ?? 'no_session',
          linkId: permitted ? (input.marketing?.linkId ?? null) : null,
          creativeId: permitted ? (input.marketing?.creativeId ?? null) : null,
        },
      });
      return { order: order!, created: true };
    });
  } catch (error) {
    // The intent was taken by a concurrent request between our lookup and insert: use it.
    if (isUniqueViolation(error)) {
      const [found] = await ctx.db((tx) => tx.select().from(orders).where(mine(input.intentKey)).limit(1));
      if (found) return { order: found, created: false };
    }
    throw error;
  }
}

async function openProviderCheckout(
  ctx: Ctx,
  order: Order,
  opts: { base: string; productName: string; landingSlug: string; reused: boolean },
): Promise<CheckoutStarted> {
  const provider = await providerForOrder(ctx, order);
  const expiresAt = order.checkoutExpiresAt ?? new Date(ctx.now().getTime() + CHECKOUT_TTL_MS);
  if (expiresAt.getTime() <= ctx.now().getTime() + MINUTE) {
    throw new BlockedError('checkout_expired', 'This checkout has expired. Open the page again to start a new one.');
  }
  const metadata: Record<string, string> = {};
  if (order.campaignId) metadata.campaign_id = order.campaignId;
  if (order.creativeId) metadata.creative_id = order.creativeId;
  if (order.linkId) metadata.link_id = order.linkId;
  const session = await provider.createCheckout({
    orderId: order.id,
    orderNumber: order.number,
    amountMinor: order.amountMinor,
    currency: order.currency,
    productName: opts.productName,
    successUrl: `${opts.base}/order/${order.publicToken}`,
    cancelUrl: `${opts.base}/p/${opts.landingSlug}`,
    expiresAt,
    idempotencyKey: `checkout:${order.id}`,
    metadata,
  });
  await ctx.db(async (tx) => {
    // Concurrent submits of one intent all reach this point with the same provider session
    // (one idempotency key per order). Only the first to store it logs and queues the expiry.
    const [current] = await tx
      .select({ status: orders.status, providerSessionId: orders.providerSessionId })
      .from(orders)
      .where(and(eq(orders.id, order.id), eq(orders.workspaceId, ctx.workspaceId)))
      .for('update')
      .limit(1);
    if (!current) throw new NotFoundError('Order');
    const first = current.providerSessionId === null;
    const [updated] = await tx
      .update(orders)
      .set({
        providerSessionId: session.providerSessionId,
        checkoutUrl: session.url,
        status: sql`case when ${orders.status} = 'pending' then 'awaiting_payment' else ${orders.status} end`,
        updatedAt: ctx.now(),
      })
      .where(and(eq(orders.id, order.id), eq(orders.workspaceId, ctx.workspaceId)))
      .returning({ status: orders.status });
    if (!updated) throw new NotFoundError('Order');
    if (first) {
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'order.awaiting_payment',
        summary: `Order ${order.number} is waiting for payment at the ${provider.id === 'mock' ? 'test (mock)' : 'Stripe'} checkout.`,
        subjectType: 'order',
        subjectId: order.id,
        orderId: order.id,
        productId: order.productId,
        detail: { provider: provider.id, from: current.status, to: updated.status },
      });
      // Converge an abandoned checkout to "expired" once the provider closes it.
      await enqueueJob(ctx, {
        type: 'order.reconcile',
        taskKey: `order.reconcile:${order.id}:expiry`,
        payload: { orderId: order.id },
        runAt: new Date(expiresAt.getTime() + 5 * MINUTE),
        subject: { type: 'order', id: order.id },
      });
    }
  });
  return { orderId: order.id, orderNumber: order.number, redirectUrl: session.url, reused: opts.reused };
}

/** Validate a checkout request body (form post or JSON) for the route. */
export function parseCheckoutRequest(value: unknown): z.output<typeof checkoutInputSchema> {
  const result = checkoutInputSchema.safeParse(value);
  if (!result.success) throw new ValidationError('The checkout request is missing the page version.');
  return result.data;
}
