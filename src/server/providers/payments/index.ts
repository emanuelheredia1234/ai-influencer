/**
 * Payments provider layer (ARCHITECTURE §7). `getPaymentProvider(ctx)` selects Stripe when the
 * workspace (or deployment) has a Stripe secret key, and the mock otherwise; demo workspaces
 * always get the mock because `resolveCredential` returns null there.
 */
import { maskSecret } from '@/lib/crypto';
import type { Ctx } from '@/server/core';
import { resolveCredential } from '../credentials';
import type { ConnectionStatus } from '../types';
import { createMockPaymentProvider } from './mock';
import { createStripeProvider, isStripeSecretKey, stripeKeyMode } from './stripe';
import type { PaymentProvider } from './types';

export * from './types';
export { deriveState, normalizeRefundStatus, summarizeRefunds, type PaymentFacts, type RefundSummary } from './derive';
export {
  STRIPE_API_VERSION,
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_WEBHOOK_TOLERANCE_SECONDS,
  buildCheckoutSessionParams,
  createStripeProvider,
  fetchStripeState,
  isStripeSecretKey,
  mapStripeError,
  signStripeTestPayload,
  stripeClient,
  stripeEventRefs,
  stripeKeyMode,
  validateCheckoutInput,
  verifyStripeEvent,
  withSessionPlaceholder,
  type StripeKeyMode,
  type StripeProviderConfig,
  type StripeWebhookOptions,
} from './stripe';
export {
  MOCK_SIGNATURE_HEADER,
  createMockPaymentProvider,
  fetchMockState,
  getMockSession,
  mockDispute,
  mockExpire,
  mockFail,
  mockPay,
  mockRefund,
  verifyMockPaymentEvent,
  type MockPaymentEvent,
  type MockWebhookOptions,
  type MockSession,
} from './mock';

export interface PaymentProviderOptions {
  /** Injected transport for tests. */
  fetch?: typeof fetch;
}

export async function getPaymentProvider(ctx: Ctx, opts: PaymentProviderOptions = {}): Promise<PaymentProvider> {
  const key = await resolveCredential(ctx, 'stripe');
  if (!key || !isStripeSecretKey(key.secret)) return createMockPaymentProvider(ctx);
  const webhook = await resolveCredential(ctx, 'stripe_webhook');
  return createStripeProvider({
    secretKey: key.secret,
    webhookSecrets: [webhook?.secret],
    now: ctx.now,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
}

/** Live for a live key, test for a test key, simulated for the mock. Never shows the secret. */
export async function describePaymentsConnection(ctx: Ctx): Promise<ConnectionStatus> {
  const key = await resolveCredential(ctx, 'stripe');
  if (!key) {
    return {
      key: 'payments',
      label: 'Simulator',
      mode: 'simulated',
      source: 'none',
      detail: ctx.workspace.isDemo
        ? 'The sample workspace uses the mock checkout. No real payment can happen here.'
        : 'Checkout uses the mock provider. No real payment can happen until a Stripe key is added.',
      action: ctx.workspace.isDemo ? undefined : 'Add a Stripe test key on Settings → Connections to try a real test checkout.',
    };
  }
  const masked = maskSecret(key.secret);
  const mode = isStripeSecretKey(key.secret) ? stripeKeyMode(key.secret) : 'unknown';
  if (mode === 'unknown') {
    return {
      key: 'payments',
      label: 'Stripe',
      mode: 'error',
      source: key.source,
      masked,
      detail: 'The saved Stripe key is not a secret key (sk_… or rk_…), so checkout falls back to the mock provider.',
      action: 'Replace it with a Stripe secret or restricted key.',
    };
  }
  const webhook = await resolveCredential(ctx, 'stripe_webhook');
  const webhookNote = webhook ? '' : ' Payment events cannot be verified yet: the webhook signing secret is missing.';
  return {
    key: 'payments',
    label: 'Stripe',
    mode,
    source: key.source,
    masked,
    detail:
      mode === 'live'
        ? `Stripe live key: buyers pay real money.${webhookNote}`
        : `Stripe test key: checkout works with test cards and no money moves.${webhookNote}`,
    action: webhook ? undefined : 'Add the webhook signing secret (whsec_…) on Settings → Connections.',
  };
}
