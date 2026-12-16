/**
 * The edges of the front door (`/`):
 *
 * - a browser whose session cookie the server no longer honours is sent through
 *   /api/session/expired, which drops the cookie, so the next visit to `/` shows the landing
 *   page instead of bouncing to the console and on to sign-in; a cookie that still names a live
 *   session is never dropped there;
 * - without a configured public URL, the social card is built on the address the request came
 *   in on, not on http://localhost;
 * - the sample pages are linked only once this process has finished seeding them.
 */
import { load } from 'cheerio';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestDb } from '../helpers/db';
import { html } from './render';

const jar = new Map<string, string>();
let requestHeaders = new Headers();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    has: (name: string) => jar.has(name),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => requestHeaders,
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect:${url}`), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

/** Where `work` redirects to, or null when it returns normally. */
async function redirectOf(work: () => Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('redirect:')) return message.slice('redirect:'.length);
    throw error;
  }
}

describe('a browser with a session cookie the server no longer honours', () => {
  useTestDb();

  beforeEach(() => {
    jar.clear();
  });

  it('is sent through /api/session/expired, which drops the cookie and goes on to /login', async () => {
    const core = await import('@/server/core');
    const { getPageCtx } = await import('@/app/(studio)/app/_lib/ctx');
    const { GET } = await import('@/app/api/session/expired/route');

    jar.set(core.SESSION_COOKIE, 'a-session-the-server-never-issued');
    expect(await redirectOf(() => getPageCtx())).toBe('/api/session/expired');
    expect(await redirectOf(() => GET())).toBe('/login');
    expect(jar.has(core.SESSION_COOKIE)).toBe(false);

    // Without any cookie the console goes straight to sign-in, as before.
    expect(await redirectOf(() => getPageCtx())).toBe('/login');
  });

  it('keeps a cookie that still names a live session, so the address cannot sign anyone out', async () => {
    const core = await import('@/server/core');
    const { GET } = await import('@/app/api/session/expired/route');
    const { user } = await core.registerAccount({ email: 'door@example.test', name: 'Door', password: 'a long door passphrase', workspaceName: 'Door Co' });
    const session = await core.createSession(user.id);

    jar.set(core.SESSION_COOKIE, session.token);
    expect(await redirectOf(() => GET())).toBe('/login');
    expect(jar.get(core.SESSION_COOKIE)).toBe(session.token);
    expect(await core.getOptionalCtx()).not.toBeNull();
  });
});

describe('the landing page metadata without a configured public URL', () => {
  const saved = { APP_URL: process.env.APP_URL, REPLIT_DOMAINS: process.env.REPLIT_DOMAINS, REPLIT_DEV_DOMAIN: process.env.REPLIT_DEV_DOMAIN };

  beforeEach(() => {
    delete process.env.APP_URL;
    delete process.env.REPLIT_DOMAINS;
    delete process.env.REPLIT_DEV_DOMAIN;
    return () => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
  });

  it('builds the social card on the forwarded host and protocol', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/page');
    requestHeaders = new Headers({ host: '127.0.0.1:3000', 'x-forwarded-host': 'studio.example.com', 'x-forwarded-proto': 'https' });
    const metadata = await generateMetadata();
    expect(metadata.metadataBase?.toString()).toBe('https://studio.example.com/');
    expect(metadata.alternates?.canonical).toBe('/');
  });

  it('falls back to the Host header, and leaves the base out for anything that is not a plain host', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/page');
    requestHeaders = new Headers({ host: 'studio.internal:8080' });
    expect((await generateMetadata()).metadataBase?.toString()).toBe('http://studio.internal:8080/');

    requestHeaders = new Headers({ host: 'evil.example/@x', 'x-forwarded-proto': 'https' });
    expect((await generateMetadata()).metadataBase).toBeUndefined();
    requestHeaders = new Headers({ host: 'studio.example.com', 'x-forwarded-proto': 'javascript' });
    expect((await generateMetadata()).metadataBase).toBeUndefined();
  });

  it('prefers the configured URL', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/page');
    process.env.APP_URL = 'https://configured.example.org';
    requestHeaders = new Headers({ host: 'other.example.com' });
    expect((await generateMetadata()).metadataBase?.toString()).toBe('https://configured.example.org/');
  });
});

describe('the sample pages', () => {
  it('are linked only once this process has finished seeding them', async () => {
    const { isDemoReady, markDemoReady } = await import('@/lib/demo-ready');
    const { Landing } = await import('@/app/(marketing)/_parts/landing');
    const links = (ready: boolean) => load(html(<Landing signupOpen samples samplePages={ready} />))('a[href^="/p/"]').length;
    const state = globalThis as unknown as { __studioDemoReady?: boolean };
    const before = state.__studioDemoReady;
    delete state.__studioDemoReady;
    expect(isDemoReady()).toBe(false);
    expect(links(isDemoReady())).toBe(0);
    markDemoReady();
    expect(links(isDemoReady())).toBe(2);
    state.__studioDemoReady = before;
  });
});
