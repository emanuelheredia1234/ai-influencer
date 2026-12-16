import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { SESSION_COOKIE, getOptionalCtx, type Ctx } from '@/server/core';

/**
 * The signed-in user and their active workspace, for console pages and layouts.
 *
 * Without a valid session it redirects: to /login when the browser has no session cookie, and
 * through /api/session/expired when it has one the server no longer honours, which drops a dead
 * cookie before going on to /login (so the front door shows the landing page again rather than
 * bouncing back here). Wrapped in React `cache()`, so the layout and every component of one
 * request share a single session lookup. Call it in every page that reads data: layouts are not
 * re-run on each navigation, pages are.
 *
 * Server Actions call `getCtx()` from `@/server/core` directly; they are separate requests.
 */
export const getPageCtx: () => Promise<Ctx> = cache(async () => {
  const ctx = await getOptionalCtx();
  if (ctx) return ctx;
  const hasCookie = (await cookies()).has(SESSION_COOKIE);
  redirect(hasCookie ? '/api/session/expired' : '/login');
});
