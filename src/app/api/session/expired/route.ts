import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SESSION_COOKIE, clearSessionCookie, readSession } from '@/server/core';

// Always answered live: it reads and may clear this browser's cookie.
export const dynamic = 'force-dynamic';

/**
 * Where the console sends a browser whose session cookie no longer opens a workspace. When the
 * server no longer knows the session (signed out elsewhere, expired, or a database that was
 * reset), the cookie is dropped, so the front door shows the landing page again on the next
 * visit instead of sending the visitor to the console and on to sign-in. A cookie that still
 * names a live session is kept: an account without a workspace is told why on the sign-in page,
 * and a link to this address cannot sign anyone out.
 */
export async function GET(): Promise<never> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token && (await readSession(token)) === null) await clearSessionCookie();
  redirect('/login');
}
