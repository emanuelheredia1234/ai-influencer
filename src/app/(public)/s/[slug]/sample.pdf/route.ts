import { readSamplePdfBySlug } from '@/server/creation';

export const dynamic = 'force-dynamic';

const NOT_FOUND_HEADERS = { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' };

/**
 * The private sample as a PDF (REQUIREMENTS N3). The unguessable slug is the only key; the file
 * is never public otherwise, never indexed and never cached by shared caches.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  const found = await readSamplePdfBySlug(slug);
  if (!found) return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS });
  return new Response(new Uint8Array(found.bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(found.bytes.length),
      'Content-Disposition': `inline; filename="${found.fileName.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
