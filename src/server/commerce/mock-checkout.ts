/**
 * The mock provider's hosted checkout page (`/checkout/mock/<orderId>`), clearly a TEST
 * CHECKOUT. Its buttons drive the mock provider's control functions; each control returns the
 * signed event the provider would send, which is delivered to the same intake the webhook route
 * uses, then the order is reconciled so the buyer lands on an up-to-date order page.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { withSystem } from '@/db/client';
import { orders, workspaces } from '@/db/schema';
import type { Role } from '@/db/types';
import { ConflictError, ForbiddenError, NotFoundError } from '@/lib/errors';
import { systemCtx, type Ctx } from '@/server/core';
import { getMockSession, mockExpire, mockFail, mockPay, type MockPaymentEvent } from '@/server/providers/payments';
import { readProduct } from './external-reads';
import { reconcileOrder } from './reconcile';
import { type OrderStatus } from './shared';
import { ingestPaymentEvent } from './webhooks';

export interface MockCheckoutView {
  orderId: string;
  orderNumber: string;
  productName: string;
  amountMinor: number;
  currency: string;
  status: OrderStatus;
  sessionStatus: 'open' | 'complete' | 'expired';
  payment: 'unpaid' | 'failed' | 'paid';
  failures: number;
  expiresAt: Date;
  successUrl: string;
  cancelUrl: string;
  workspace: { name: string; isDemo: boolean; timezone: string };
  /**
   * Whether this visitor may complete the simulated payment. In the sample workspace anyone
   * may; in a real workspace only a signed-in owner or editor of it (testing the flow before
   * Stripe is connected), so neither a visitor nor a read-only viewer can mark an order paid.
   */
  payAllowed: boolean;
}

/** Who is looking at the test checkout: the workspace and role of their signed-in session, if any. */
export interface MockCheckoutViewer {
  workspaceId: string | null;
  role: Role | null;
}

function mayPay(order: { workspaceId: string }, isDemo: boolean, viewer: MockCheckoutViewer | undefined): boolean {
  if (isDemo || viewer === undefined) return true;
  // Paying changes state (entitlement, delivery, ledger): viewers are read-only.
  return viewer.workspaceId === order.workspaceId && (viewer.role === 'owner' || viewer.role === 'editor');
}

const ORDER_ID = z.string().regex(/^ord_[a-z2-7]{16}$/);

async function load(orderId: string, now?: () => Date): Promise<{ ctx: Ctx; order: typeof orders.$inferSelect; workspaceName: string; isDemo: boolean }> {
  if (!ORDER_ID.safeParse(orderId).success) throw new NotFoundError('Test checkout');
  const [row] = await withSystem((tx) =>
    tx
      .select({ order: orders, name: workspaces.name, isDemo: workspaces.isDemo })
      .from(orders)
      .innerJoin(workspaces, eq(workspaces.id, orders.workspaceId))
      .where(and(eq(orders.id, orderId), eq(orders.provider, 'mock')))
      .limit(1),
  );
  if (!row || !row.order.providerSessionId) throw new NotFoundError('Test checkout');
  const ctx = await systemCtx(row.order.workspaceId, { actorName: 'Test checkout', ...(now ? { now } : {}) });
  return { ctx, order: row.order, workspaceName: row.name, isDemo: row.isDemo };
}

/** What the test checkout page shows, or null for an unknown order. */
export async function getMockCheckout(
  orderId: string,
  opts: { now?: () => Date; viewer?: MockCheckoutViewer } = {},
): Promise<MockCheckoutView | null> {
  let loaded;
  try {
    loaded = await load(orderId, opts.now);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
  const { ctx, order } = loaded;
  const session = await getMockSession(ctx, order.providerSessionId!);
  if (!session) return null;
  const product = await ctx.db((tx) => readProduct(tx, ctx.workspaceId, order.productId));
  const expired = session.status === 'open' && session.payment !== 'paid' && new Date(session.expiresAt).getTime() <= ctx.now().getTime();
  return {
    orderId: order.id,
    orderNumber: order.number,
    productName: product?.name ?? session.productName,
    amountMinor: session.amountMinor,
    currency: session.currency,
    status: order.status,
    sessionStatus: expired ? 'expired' : session.status,
    payment: session.payment,
    failures: session.failures,
    expiresAt: new Date(session.expiresAt),
    successUrl: session.successUrl,
    cancelUrl: session.cancelUrl,
    workspace: { name: loaded.workspaceName, isDemo: loaded.isDemo, timezone: ctx.workspace.settings.timezone },
    payAllowed: mayPay(order, loaded.isDemo, opts.viewer),
  };
}

async function deliver(ctx: Ctx, orderId: string, event: MockPaymentEvent): Promise<void> {
  await ingestPaymentEvent('mock', event.rawBody, event.headers, { now: ctx.now() });
  await reconcileOrder(ctx, orderId);
}

const emailSchema = z.email('Enter an email address, or leave it blank.').max(320);

/**
 * Pay. Returns where to send the buyer (the order page). Pass `viewer` from a public request:
 * in a real workspace only its own signed-in owners and editors may complete a simulated payment.
 * Trusted callers (the demo seed, tests) omit it.
 */
export async function payMockCheckout(
  orderId: string,
  input: { email?: string | null } = {},
  opts: { now?: () => Date; viewer?: MockCheckoutViewer } = {},
): Promise<{ redirectUrl: string }> {
  const { ctx, order, isDemo } = await load(orderId, opts.now);
  if (!mayPay(order, isDemo, opts.viewer)) {
    throw new ForbiddenError(
      'This shop is not taking payments yet. A simulated payment can only be completed by a signed-in owner or editor of the shop.',
    );
  }
  const email = input.email?.trim() ? emailSchema.parse(input.email.trim()) : undefined;
  const session = await getMockSession(ctx, order.providerSessionId!);
  if (!session) throw new NotFoundError('Test checkout');
  const event = await mockPay(ctx, session.sessionId, email ? { email } : {});
  await deliver(ctx, order.id, event);
  return { redirectUrl: session.successUrl.replace('{CHECKOUT_SESSION_ID}', session.sessionId) };
}

/** Decline this attempt. The checkout stays open, as at a real provider. */
export async function failMockCheckout(orderId: string, opts: { now?: () => Date } = {}): Promise<{ failures: number }> {
  const { ctx, order } = await load(orderId, opts.now);
  const event = await mockFail(ctx, order.providerSessionId!);
  await deliver(ctx, order.id, event);
  const session = await getMockSession(ctx, order.providerSessionId!);
  return { failures: session?.failures ?? 1 };
}

/** Leave without paying: the test checkout closes. Returns the page the buyer came from. */
export async function cancelMockCheckout(orderId: string, opts: { now?: () => Date } = {}): Promise<{ redirectUrl: string }> {
  const { ctx, order } = await load(orderId, opts.now);
  const session = await getMockSession(ctx, order.providerSessionId!);
  if (!session) throw new NotFoundError('Test checkout');
  if (session.payment === 'paid') throw new ConflictError('This test payment already went through.');
  const event = await mockExpire(ctx, session.sessionId);
  await deliver(ctx, order.id, event);
  return { redirectUrl: session.cancelUrl };
}
