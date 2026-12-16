import { cookies } from 'next/headers';
import { SESSION_COOKIE, readSession } from '@/server/core';

/** Shown when the password is right but the account no longer belongs to any workspace. */
export const NO_WORKSPACE_MESSAGE =
  'This account is no longer a member of any workspace. Ask a workspace owner to send you a new invitation, then open the link in it.';

/**
 * True when the browser holds a valid session whose account has no workspace left, e.g. a
 * member removed from their last workspace while signed in. The console sends them to
 * /login; the sign-in page uses this to say why instead of showing a bare form.
 */
export async function signedInWithoutWorkspace(): Promise<boolean> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return false;
  const session = await readSession(token);
  return session !== null && session.workspace === null;
}
