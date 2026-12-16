/**
 * POST /api/webhooks/upload-post — Upload-Post deliveries (upload finished, account connected,
 * disconnected or needing reauth, analytics checkpoints).
 *
 * The signature is verified on the exact raw body with UPLOAD_POST_WEBHOOK_SECRET before
 * anything is parsed or trusted. Work is queued and the answer is fast (Upload-Post waits at most
 * 10 s). A 4xx tells Upload-Post not to retry: only an untrusted or malformed delivery gets one.
 * The body is never stored or logged.
 */
import { handleUploadPostWebhook } from '@/server/distribution';
import { PublishingError } from '@/server/providers/publishing';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_BODY_BYTES = 256 * 1024;

export async function POST(request: Request): Promise<Response> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return Response.json({ received: false, error: 'too_large' }, { status: 413 });
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return Response.json({ received: false, error: 'too_large' }, { status: 413 });
  try {
    const result = await handleUploadPostWebhook(rawBody, request.headers, { now: new Date() });
    return Response.json({ received: true, status: result.status });
  } catch (error) {
    if (error instanceof PublishingError) {
      // No secret configured is our side: 503, so Upload-Post keeps the delivery and retries.
      const status = error.providerCode === 'missing_secret' ? 503 : error.reason === 'auth' ? 401 : 400;
      return Response.json({ received: false, error: error.providerCode ?? error.reason }, { status });
    }
    console.error('[webhooks/upload-post] could not process the delivery:', error instanceof Error ? error.name : 'error');
    return Response.json({ received: false, error: 'internal' }, { status: 500 });
  }
}
