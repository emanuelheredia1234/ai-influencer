import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SESSION_COOKIE } from '@/server/core';

/**
 * The front door. With a session cookie go to the console, which checks the session and sends
 * an expired one to sign-in; without one go straight to sign-in. It deliberately does not
 * touch the database, so it answers at once even while the database is still starting.
 */
export default async function RootPage() {
  const hasSession = (await cookies()).has(SESSION_COOKIE);
  redirect(hasSession ? '/app' : '/login');
}
