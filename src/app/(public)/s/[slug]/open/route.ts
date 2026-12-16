import { cookies } from 'next/headers';
import { readSession, SESSION_COOKIE } from '@/server/core';
import { recordSampleOpen } from '@/server/creation';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };

/** Link previews, crawlers and automated browsers are not people opening the sample. */
const NOT_A_PERSON = /bot|crawler|spider|preview|facebookexternalhit|slackbot|whatsapp|discord|telegram|embedly|headless|curl|wget|python-requests/i;

/**
 * One open of the private sample (REQUIREMENTS N4), sent by the page itself once per browser
 * per day. Nothing about the visitor is stored: only that the sample was opened. Requests from
 * other sites, bots, and members of the seller's workspace signed in to the studio are not
 * counted. Always answers 204, so the response says nothing about the slug.
 */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  const fetchSite = request.headers.get('sec-fetch-site');
  const userAgent = request.headers.get('user-agent') ?? '';
  if ((fetchSite && fetchSite !== 'same-origin') || NOT_A_PERSON.test(userAgent)) {
    return new Response(null, { status: 204, headers: HEADERS });
  }
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = token ? await readSession(token).catch(() => null) : null;
  await recordSampleOpen(slug, { viewerUserId: session?.user.id ?? null }).catch(() => undefined);
  return new Response(null, { status: 204, headers: HEADERS });
}
