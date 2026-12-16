/**
 * A Stripe test-mode payment in a real workspace delivers nothing unless a signed-in member of
 * the workspace started the checkout (the owner testing it). The sample workspace keeps
 * delivering. Stripe is replaced by an in-memory test-mode provider: no network.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { activityLog, entitlements } from '@/db/schema';
import type { CheckoutInput, PaymentProvider, ProviderPaymentState } from '@/server/providers/payments';

const stripe = vi.hoisted(() => ({ sessions: new Map<string, { amountMinor: number; currency: string; successUrl: string }>(), paid: new Set<string>() }));

vi.mock('@/server/providers/payments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/providers/payments')>();
  const fake: PaymentProvider = {
    id: 'stripe',
    isTest: true,
    async createCheckout(input: CheckoutInput) {
      const id = `cs_test_${input.orderId}`;
      stripe.sessions.set(id, { amountMinor: input.amountMinor, currency: input.currency.toUpperCase(), successUrl: input.successUrl });
      return { providerSessionId: id, url: `https://checkout.stripe.test/${id}`, expiresAt: input.expiresAt };
    },
    async verifyWebhook() {
      throw new Error('not used');
    },
    async fetchState(ref): Promise<ProviderPaymentState> {
      const session = stripe.sessions.get(ref.sessionId ?? '')!;
      const paid = stripe.paid.has(ref.sessionId ?? '');
      return {
        status: paid ? 'paid' : 'open',
        amountMinor: session.amountMinor,
        currency: session.currency,
        ...(paid ? { paidAt: new Date('2026-12-07T15:05:00.000Z'), paymentIntentId: `pi_${ref.sessionId}`, chargeId: `ch_${ref.sessionId}` } : {}),
        feeMinor: paid ? 65 : null,
        netMinor: paid ? session.amountMinor - 65 : null,
        refunds: [],
        disputes: [],
        livemode: false,
      } as ProviderPaymentState;
    },
  };
  return { ...actual, getPaymentProvider: async () => fake };
});

const { getOrder, getPublicOrder, issueBuyerDownloadLink, reconcileOrder } = await import('@/server/commerce');
const { publicCtx, systemCtx } = await import('@/server/core');
const { startCheckout } = await import('@/server/commerce');
const { useTestDb: attachTestDb } = await import('../helpers/db');
const { fixedClock } = await import('../helpers/factories');
const { setupShop } = await import('./helpers');

attachTestDb();

async function payInStripeTestMode(shop: Awaited<ReturnType<typeof setupShop>>, viewer: { workspaceId: string | null } | undefined) {
  const ctx = await publicCtx(shop.ctx.workspaceId, { now: shop.clock.now });
  const started = await startCheckout(ctx, { landingPageVersionId: shop.versionB, sessionRef: null }, { baseUrl: 'https://studio.example.test', viewer });
  const detail = (await getOrder(shop.ctx, started.orderId))!;
  stripe.paid.add(detail.order.providerSessionId!);
  await reconcileOrder(await systemCtx(shop.ctx.workspaceId, { now: shop.clock.now }), started.orderId);
  const publicToken = stripe.sessions.get(detail.order.providerSessionId!)!.successUrl.split('/order/')[1]!.split('?')[0]!;
  return { ...(await getOrder(shop.ctx, started.orderId))!.order, publicToken };
}

describe('Stripe test-mode delivery outside the sample workspace', () => {
  it('a visitor paying with a test card gets no file and a clear message; the order is still recorded', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const order = await payInStripeTestMode(shop, { workspaceId: null });
    expect(order).toMatchObject({ status: 'paid', provider: 'stripe', isTest: true, placedByMember: false });

    const granted = await shop.ctx.db((tx) => tx.select().from(entitlements).where(eq(entitlements.orderId, order.id)));
    expect(granted).toEqual([]);
    const page = (await getPublicOrder(order.publicToken))!;
    expect(page).toMatchObject({ status: 'paid', canDownload: false, fileMissing: false });
    expect(page.withheldReason).toMatch(/Stripe test mode/);
    await expect(issueBuyerDownloadLink(order.publicToken, { now: clock.now })).rejects.toMatchObject({ code: 'test_payment' });
    const trail = await shop.ctx.db((tx) =>
      tx.select().from(activityLog).where(and(eq(activityLog.orderId, order.id), eq(activityLog.action, 'delivery.withheld_test_payment'))),
    );
    expect(trail).toHaveLength(1);

    // A member of another workspace is still a visitor here.
    const other = await payInStripeTestMode(shop, { workspaceId: 'ws_someoneelse00000' });
    expect((await getPublicOrder(other.publicToken))!.canDownload).toBe(false);
  });

  it('the owner testing their own checkout, signed in, gets the file', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock);
    const order = await payInStripeTestMode(shop, { workspaceId: shop.ctx.workspaceId });
    expect(order.placedByMember).toBe(true);
    expect((await getPublicOrder(order.publicToken))!).toMatchObject({ canDownload: true, withheldReason: null });
    expect((await issueBuyerDownloadLink(order.publicToken, { now: clock.now })).url).toMatch(/\/d\//);
  });

  it('the sample workspace keeps delivering', async () => {
    const clock = fixedClock('2026-12-07T15:00:00.000Z');
    const shop = await setupShop(clock, { isDemo: true });
    const order = await payInStripeTestMode(shop, undefined);
    expect((await getPublicOrder(order.publicToken))!).toMatchObject({ canDownload: true, withheldReason: null });
  });
});
