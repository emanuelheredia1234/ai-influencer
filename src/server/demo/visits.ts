/**
 * Simulated visitors, driven through the same public entry points a phone would use: the tracked
 * redirect (`/go/<slug>`), the landing page session handshake, the server-side checkout start and
 * the mock payment provider. Each step takes the demo clock's time, so the sample history has
 * real, dated clicks, sessions, checkout starts, orders and payment events.
 */
import { publicCtx } from '@/server/core';
import { payMockCheckout, startCheckout } from '@/server/commerce';
import { establishSession, resolveRedirect } from '@/server/traffic';
import type { Seed } from './context';

export const PHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';
/** A chat app unfurling the pasted link (reported as a preview, never as a visit). */
export const PREVIEW_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
/** A crawler following the link (reported as a bot). */
export const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

/** Base URL written into the provider's success and cancel URLs of sample checkouts. */
const SAMPLE_BASE_URL = 'https://studio.invalid';

export interface VisitInput {
  linkSlug: string;
  pageSlug: string;
  versionId: string;
  userAgent: string;
  /** Reuse a visitor id for a returning visitor. */
  visitorId?: string | null;
  /** Tap the link but never open the page (closed tab, slow load). */
  clickOnly?: boolean;
}

export interface Visit {
  clickId: string | null;
  sessionRef: string | null;
  visitorId: string | null;
}

export async function visit(seed: Seed, input: VisitInput): Promise<Visit> {
  const now = seed.clock.now();
  const redirect = await resolveRedirect(
    { slug: input.linkSlug, method: 'GET', header: (name) => (name.toLowerCase() === 'user-agent' ? input.userAgent : null), now },
    { log: () => undefined },
  );
  if (redirect.kind !== 'redirect') throw new Error(`Demo seed: /go/${input.linkSlug} did not redirect (${redirect.kind}).`);
  if (input.clickOnly || redirect.classification !== 'human') return { clickId: redirect.clickId, sessionRef: null, visitorId: null };
  const session = await establishSession({
    slug: input.pageSlug,
    versionId: input.versionId,
    clickRef: redirect.clickId,
    consent: 'unset',
    visitorId: input.visitorId ?? null,
    userAgent: input.userAgent,
    now: new Date(now.getTime() + 20_000),
  });
  if (!session) throw new Error(`Demo seed: the landing page /p/${input.pageSlug} did not open.`);
  return { clickId: redirect.clickId, sessionRef: session.sessionRef, visitorId: session.visitorId };
}

/** Start a checkout from the page version the visitor saw. Returns the local order id. */
export async function startSampleCheckout(seed: Seed, input: { versionId: string; sessionRef: string | null }): Promise<string> {
  const ctx = await publicCtx(seed.ctx.workspaceId, { now: seed.clock.now });
  const started = await startCheckout(ctx, { landingPageVersionId: input.versionId, sessionRef: input.sessionRef }, { baseUrl: SAMPLE_BASE_URL });
  return started.orderId;
}

/** The buyer pays on the mock checkout; the payment event is verified and processed. */
export async function paySampleCheckout(seed: Seed, orderId: string): Promise<void> {
  await payMockCheckout(orderId, {}, { now: seed.clock.now });
}

export function phoneAgent(i: number): string {
  return i % 3 === 2 ? ANDROID_UA : PHONE_UA;
}
