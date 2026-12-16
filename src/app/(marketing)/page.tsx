import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { isDemoReady } from '@/lib/demo-ready';
import { configuredAppUrl, env } from '@/lib/env';
import { SESSION_COOKIE } from '@/server/core';
import { Landing } from './_parts/landing';

const TITLE = 'AI Influencer Studio · Product in, campaign out, every sale traced';
const DESCRIPTION = 'Turn a product file or a website into a campaign. Follow the clicks through checkout and see what each sale earned.';

/** The configured public URL (APP_URL or the Replit domain), if any. */
function configuredBase(): URL | undefined {
  const base = configuredAppUrl();
  if (!base) return undefined;
  try {
    return new URL(base);
  } catch {
    return undefined;
  }
}

const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i;

/** The first value of a header that proxies may send as a comma-separated list. */
function firstOf(value: string | null): string | undefined {
  return value?.split(',')[0]?.trim() || undefined;
}

/**
 * Without a configured URL, the address this request came in on: the forwarded host and protocol
 * a proxy (or Next's own server) sets, else the Host header. Anything that is not a plain host
 * name or an http(s) protocol is ignored, and then the social image is left out rather than
 * pointed at a guessed host.
 */
async function requestBase(): Promise<URL | undefined> {
  const list = await headers();
  const host = firstOf(list.get('x-forwarded-host')) ?? firstOf(list.get('host'));
  const proto = (firstOf(list.get('x-forwarded-proto')) ?? 'http').toLowerCase();
  if (!host || !HOST.test(host) || (proto !== 'http' && proto !== 'https')) return undefined;
  try {
    return new URL(`${proto}://${host}`);
  } catch {
    return undefined;
  }
}

/**
 * Read at request time. The social card, the canonical link and og:url are absolute URLs on the
 * deployment's configured address, or on the address the visitor used when none is configured.
 */
export async function generateMetadata(): Promise<Metadata> {
  const base = configuredBase() ?? (await requestBase());
  return {
    ...(base ? { metadataBase: base, alternates: { canonical: '/' } } : {}),
    title: { absolute: TITLE },
    description: DESCRIPTION,
    openGraph: {
      type: 'website',
      siteName: 'AI Influencer Studio',
      title: TITLE,
      description: DESCRIPTION,
      ...(base ? { url: '/' } : {}),
    },
    twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION },
  };
}

/**
 * The front door. A visitor with a session cookie goes to the console, which checks the session
 * (and drops a cookie the server no longer honours, so the next visit shows this page again);
 * everyone else gets the landing page. It deliberately does not touch the database: sign-up
 * state comes from the environment and the sample pages' readiness from this process, so it
 * answers at once even while the database is still starting.
 */
export default async function HomePage() {
  if ((await cookies()).has(SESSION_COOKIE)) redirect('/app');
  return <Landing signupOpen={env.allowSignup} samples={env.seedDemo} samplePages={env.seedDemo && isDemoReady()} />;
}
