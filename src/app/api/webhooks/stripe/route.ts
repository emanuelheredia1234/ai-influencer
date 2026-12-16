/**
 * POST /api/webhooks/stripe — Stripe events (REQUIREMENTS O2).
 *
 * The signature is verified on the exact raw body before anything is parsed or stored. The
 * deployment's STRIPE_WEBHOOK_SECRET verifies by default; an endpoint registered with
 * `?workspace=<workspace id>` is verified with that workspace's own signing secret. Then the
 * event is persisted (unique per event id), processing is queued, and Stripe gets a fast 200.
 */
import { readBodyText } from '@/lib/body';
import { MAX_PAYMENT_EVENT_BYTES, ingestPaymentEvent } from '@/server/commerce';
import { PaymentWebhookError } from '@/server/providers/payments';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const rawBody = await readBodyText(request, MAX_PAYMENT_EVENT_BYTES);
  if (rawBody === null) return Response.json({ received: false, error: 'too_large' }, { status: 413 });
  const workspaceHint = new URL(request.url).searchParams.get('workspace');
  try {
    const result = await ingestPaymentEvent('stripe', rawBody, request.headers, { workspaceHint });
    return Response.json({ received: true, status: result.status });
  } catch (error) {
    // Stripe does not retry a 4xx: only an untrusted event gets one.
    if (error instanceof PaymentWebhookError) return Response.json({ received: false, error: error.reason }, { status: 400 });
    console.error('[webhooks/stripe] could not store the event:', error instanceof Error ? error.name : 'error');
    return Response.json({ received: false, error: 'internal' }, { status: 500 });
  }
}
