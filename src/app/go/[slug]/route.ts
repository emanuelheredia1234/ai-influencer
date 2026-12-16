import { SESSION_COOKIE as STUDIO_SESSION_COOKIE } from '@/server/core';
import { resolveRedirect } from '@/server/traffic';

// Every request is a click: never cached, never prerendered.
export const dynamic = 'force-dynamic';

const BASE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  'X-Robots-Tag': 'noindex, nofollow',
  // The destination learns nothing about where the click came from beyond our own origin.
  'Referrer-Policy': 'strict-origin',
};

function notice(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f4f5f8;color:#1b1740;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}main{max-width:28rem;background:#fff;border:1px solid #e3e5ec;border-radius:16px;padding:24px}h1{font-size:1.25rem;margin:0 0 8px}p{margin:0;color:#4b5565;line-height:1.5}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
  return new Response(html, { status, headers: { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handle(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  const url = new URL(request.url);
  const cookieHeader = request.headers.get('cookie') ?? '';
  try {
    const result = await resolveRedirect({
      slug,
      method: request.method,
      header: (name) => request.headers.get(name),
      testFlag: url.searchParams.get('test') === '1',
      fromStudioSession: cookieHeader.split(/;\s*/).some((part) => part.startsWith(`${STUDIO_SESSION_COOKIE}=`)),
      now: new Date(),
    });
    switch (result.kind) {
      case 'redirect':
        // A relative Location keeps the visitor on the host they used.
        return new Response(null, { status: 302, headers: { ...BASE_HEADERS, Location: result.location } });
      case 'held':
        return notice(200, 'This offer is being updated', 'The seller is updating this offer. Please check back soon.');
      case 'disabled':
        return notice(410, 'This link is no longer active', 'The offer behind this link has ended or moved.');
      default:
        return notice(404, 'Link not found', 'Check the address and try again.');
    }
  } catch (error) {
    // Only the lookup can get here (the click write is already wrapped): nowhere to send the visitor.
    console.error(`[traffic] /go/${slug.slice(0, 48)} failed:`, error instanceof Error ? error.message : 'unknown error');
    return notice(503, 'Please try again', 'This link could not be opened just now. Try again in a moment.');
  }
}

export const GET = handle;
export const HEAD = handle;
