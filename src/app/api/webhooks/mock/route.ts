/**
 * POST /api/webhooks/mock — events of the mock payment provider (REQUIREMENTS O2).
 * Verify on the raw body → persist → queue processing → 200. A bad signature is 400.
 */
import { readBodyText } from '@/lib/body';
import { MAX_PAYMENT_EVENT_BYTES, ingestPaymentEvent } from '@/server/commerce';
import { PaymentWebhookError } from '@/server/providers/payments';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const rawBody = await readBodyText(request, MAX_PAYMENT_EVENT_BYTES);
  if (rawBody === null) return Response.json({ received: false, error: 'too_large' }, { status: 413 });
  try {
    const result = await ingestPaymentEvent('mock', rawBody, request.headers);
    return Response.json({ received: true, status: result.status });
  } catch (error) {
    if (error instanceof PaymentWebhookError) return Response.json({ received: false, error: error.reason }, { status: 400 });
    console.error('[webhooks/mock] could not store the event:', error instanceof Error ? error.name : 'error');
    return Response.json({ received: false, error: 'internal' }, { status: 500 });
  }
}
