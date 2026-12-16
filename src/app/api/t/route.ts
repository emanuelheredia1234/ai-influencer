import { cookies } from 'next/headers';
import { readBodyText } from '@/lib/body';
import {
  CONSENT_COOKIE,
  MAX_BEACON_BYTES,
  SESSION_COOKIE,
  VISITOR_COOKIE,
  beaconClientKey,
  beaconSchema,
  establishSession,
  recordBeaconEvents,
  takeBeaconToken,
} from '@/server/traffic';

// Anonymous first-party beacon: session handshake and page events. Never cached.
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function tooMany(): Response {
  return Response.json({ error: 'rate_limited' }, { status: 429, headers: { ...NO_STORE, 'Retry-After': '60' } });
}

export async function POST(request: Request): Promise<Response> {
  // Same-site pages only; a cross-site page cannot write events or sessions here.
  if (request.headers.get('sec-fetch-site') === 'cross-site') return json(403, { error: 'cross_site' });
  // Declared length first, then a bounded read: a chunked body is never buffered past the limit.
  const text = await readBodyText(request, MAX_BEACON_BYTES);
  if (text === null) return json(413, { error: 'too_large' });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json(400, { error: 'invalid_json' });
  }
  const parsed = beaconSchema.safeParse(raw);
  if (!parsed.success) return json(400, { error: 'invalid', detail: parsed.error.issues[0]?.message ?? 'invalid' });
  const input = parsed.data;
  const now = new Date();
  const clientKey = beaconClientKey(request.headers);

  try {
    if (input.kind === 'events') {
      if (!takeBeaconToken({ action: 'events', clientKey, session: input.sessionRef, now })) return tooMany();
      const result = await recordBeaconEvents({ sessionRef: input.sessionRef, events: input.events, now });
      if (result.dropped === 'rate_limited') return json(429, result);
      return json(202, result);
    }

    const jar = await cookies();
    if (!takeBeaconToken({ action: 'handshake', clientKey, session: jar.get(SESSION_COOKIE)?.value ?? null, now })) return tooMany();
    const result = await establishSession({
      slug: input.slug,
      versionId: input.versionId,
      clickRef: input.clickRef ?? null,
      consent: input.consent,
      sessionToken: jar.get(SESSION_COOKIE)?.value ?? null,
      visitorId: jar.get(VISITOR_COOKIE)?.value ?? null,
      userAgent: request.headers.get('user-agent'),
      now,
    });
    if (!result) return json(404, { error: 'unknown_page' });

    const secure = new URL(request.url).protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';
    const base = { httpOnly: true, sameSite: 'lax' as const, secure, path: '/' };
    // Necessary: keeps the consent choice and lets checkout carry its reference.
    jar.set(SESSION_COOKIE, result.sessionToken, { ...base, maxAge: 30 * 24 * 60 * 60 });
    if (input.consent === 'unset') jar.delete(CONSENT_COOKIE);
    else jar.set(CONSENT_COOKIE, input.consent, { ...base, maxAge: 180 * 24 * 60 * 60 });
    // Only while measurement is permitted: the anonymous visitor id for stable test assignment.
    if (result.visitorId) jar.set(VISITOR_COOKIE, result.visitorId, { ...base, maxAge: 180 * 24 * 60 * 60 });
    else jar.delete(VISITOR_COOKIE);

    return json(200, { sessionRef: result.sessionRef, consent: result.consent, permitted: result.permitted, experiment: result.experiment });
  } catch (error) {
    console.error('[traffic] beacon failed:', error instanceof Error ? error.message : 'unknown error');
    return json(500, { error: 'unavailable' });
  }
}
