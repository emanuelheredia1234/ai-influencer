/**
 * POST /api/checkout — start a checkout from a landing page (REQUIREMENTS O1).
 *
 * Accepts a form post or JSON with `{ landingPageVersionId, sessionRef? }` only. Price,
 * currency and offer version are resolved on the server. Answers 303 to the provider's hosted
 * checkout (or, for `Accept: application/json`, the URL as JSON).
 */
import { readBodyText } from '@/lib/body';
import { isAppError } from '@/lib/errors';
import { getOptionalCtx, publicCtx } from '@/server/core';
import { parseCheckoutRequest, resolveCheckoutWorkspace, startCheckout } from '@/server/commerce';

export const dynamic = 'force-dynamic';

const MAX_BODY = 8 * 1024;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function errorPage(status: number, message: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Checkout unavailable</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1.25rem;color:#1b1740"><h1 style="font-size:1.375rem">Checkout is not available right now</h1><p style="color:#4b5565;line-height:1.5">${escapeHtml(message)}</p><p style="color:#4b5565;line-height:1.5">Use your browser’s back button to return to the page.</p></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function readBody(request: Request): Promise<unknown> {
  const text = await readBodyText(request, MAX_BODY);
  if (text === null) return null;
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
  if (type.includes('multipart/form-data')) return null;
  const params = new URLSearchParams(text);
  return { landingPageVersionId: params.get('landingPageVersionId') ?? undefined, sessionRef: params.get('sessionRef') };
}

export async function POST(request: Request): Promise<Response> {
  const wantsJson = (request.headers.get('accept') ?? '').includes('application/json') || (request.headers.get('content-type') ?? '').includes('application/json');
  const fail = (status: number, code: string, message: string) =>
    wantsJson ? Response.json({ ok: false, code, message }, { status, headers: { 'cache-control': 'no-store' } }) : errorPage(status, message);
  try {
    const input = parseCheckoutRequest(await readBody(request));
    const workspaceId = await resolveCheckoutWorkspace(input.landingPageVersionId);
    if (!workspaceId) return fail(404, 'not_found', 'This page is no longer available.');
    const ctx = await publicCtx(workspaceId);
    // A signed-in member testing their own checkout (see commerce withholdsTestDelivery).
    const viewer = await getOptionalCtx();
    const started = await startCheckout(ctx, input, { viewer: { workspaceId: viewer?.workspaceId ?? null } });
    if (wantsJson) {
      return Response.json({ ok: true, orderNumber: started.orderNumber, redirectUrl: started.redirectUrl }, { headers: { 'cache-control': 'no-store' } });
    }
    return new Response(null, { status: 303, headers: { location: started.redirectUrl, 'cache-control': 'no-store' } });
  } catch (error) {
    if (isAppError(error)) return fail(error.status >= 500 ? 503 : error.status, error.code, error.message);
    console.error('[checkout] failed:', error instanceof Error ? error.name : 'error');
    return fail(500, 'error', 'Something went wrong on our side. Please try again in a moment.');
  }
}
