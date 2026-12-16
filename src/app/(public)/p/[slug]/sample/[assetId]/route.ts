import { readPublicAsset } from '@/server/core';
import { pageMayShowAsset } from '@/server/traffic';

export const dynamic = 'force-dynamic';

/**
 * A sample image shown on a landing page. Only assets approved for the public (`publicOk`) and
 * placed on a version of this page are served; anything else is a plain 404.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string; assetId: string }> }): Promise<Response> {
  const { slug, assetId } = await params;
  if (!/^[a-z]{2,4}_[a-z2-7]{16}$/.test(assetId)) return new Response('Not found', { status: 404 });
  const allowed = await pageMayShowAsset(slug, assetId);
  if (!allowed) return new Response('Not found', { status: 404 });
  const found = await readPublicAsset(assetId);
  if (!found || found.asset.workspaceId !== allowed.workspaceId || !found.asset.mime.startsWith('image/')) {
    return new Response('Not found', { status: 404 });
  }
  return new Response(new Uint8Array(found.bytes), {
    status: 200,
    headers: {
      'Content-Type': found.asset.mime,
      'Content-Length': String(found.bytes.length),
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
