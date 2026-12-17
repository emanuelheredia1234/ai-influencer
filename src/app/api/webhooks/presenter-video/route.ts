/**
 * POST /api/webhooks/presenter-video?workspace=<workspace id> — Higgsfield completion notices
 * for presenter generations (stills, Soul ID, clips).
 *
 * The signature (Standard Webhooks, the workspace's `whsec_` secret, a five-minute window) is
 * verified on the exact raw body before anything is trusted; while no secret is set, a delivery
 * is only an unsigned hint. A delivery is deduplicated by its event id and only moves the
 * generation's next status check forward: results are always read through the authenticated
 * status endpoint, never taken from the body. The answer is fast (Higgsfield waits 10 s) and
 * a 4xx tells Higgsfield not to retry. The body is never stored or logged.
 */
import { readBodyText } from '@/lib/body';
import { handlePresenterVideoWebhook } from '@/server/creative';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_BODY_BYTES = 64 * 1024;

export async function POST(request: Request): Promise<Response> {
  // Declared length first, then a bounded read: a chunked body is never buffered past the limit.
  const rawBody = await readBodyText(request, MAX_BODY_BYTES);
  if (rawBody === null) return Response.json({ received: false, error: 'too_large' }, { status: 413 });
  try {
    const workspaceHint = new URL(request.url).searchParams.get('workspace');
    const answer = await handlePresenterVideoWebhook(rawBody, request.headers, { workspaceHint, now: new Date() });
    if (answer.status === 204) return new Response(null, { status: 204 });
    return Response.json(answer.body ?? {}, { status: answer.status });
  } catch (error) {
    // Our side failed: a 5xx, so Higgsfield delivers it again (polling covers it meanwhile).
    console.error('[webhooks/presenter-video] could not process the delivery:', error instanceof Error ? error.name : 'error');
    return Response.json({ received: false, error: 'internal' }, { status: 500 });
  }
}
