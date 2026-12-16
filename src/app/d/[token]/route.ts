/**
 * GET /d/<token> — a short-lived download link (REQUIREMENTS O4, F6).
 *
 * The token is signed for one delivery of one workspace and expires; the private file is read
 * only after the entitlement and the paid order are verified. Every decision is logged.
 */
import { isAppError } from '@/lib/errors';
import { redeemDownloadToken } from '@/server/commerce';

export const dynamic = 'force-dynamic';

function message(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1.25rem;color:#1b1740"><h1 style="font-size:1.375rem">${title}</h1><p style="color:#4b5565;line-height:1.5">${body}</p></body></html>`;
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await params;
  try {
    const file = await redeemDownloadToken(token);
    const ascii = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    return new Response(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        'content-type': file.mime,
        'content-length': String(file.bytes.byteLength),
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  } catch (error) {
    if (isAppError(error) && error.code === 'link_expired') {
      return message(410, 'This download link has expired', 'Open your order page again and press Download for a fresh link.');
    }
    if (isAppError(error) && error.code === 'file_missing') {
      return message(503, 'The file is not ready yet', 'The seller has been told. Try again from your order page later.');
    }
    if (isAppError(error)) return message(404, 'This download link does not work', 'Open your order page and press Download for a fresh link.');
    console.error('[download] failed:', error instanceof Error ? error.name : 'error');
    return message(500, 'The download failed', 'Something went wrong on our side. Try again in a moment.');
  }
}
