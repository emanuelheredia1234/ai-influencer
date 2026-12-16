'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { isAppError } from '@/lib/errors';
import { SESSION_COOKIE, switchWorkspace } from '@/server/core';

/** Make another of the user's workspaces the active one, then open its home page. */
export async function switchWorkspaceAction(formData: FormData): Promise<void> {
  const workspaceId = String(formData.get('workspaceId') ?? '');
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) redirect('/login');

  let signedOut = false;
  try {
    if (workspaceId) await switchWorkspace(token, workspaceId);
  } catch (error) {
    // Not a member (any more), or the session ended: nothing was switched.
    if (!isAppError(error)) throw error;
    signedOut = error.code === 'unauthenticated';
  }
  if (signedOut) redirect('/login');
  revalidatePath('/app', 'layout');
  redirect('/app');
}
