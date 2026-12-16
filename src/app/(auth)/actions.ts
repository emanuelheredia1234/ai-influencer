'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { AppError } from '@/lib/errors';
import {
  SESSION_COOKIE,
  acceptInvite,
  authenticate,
  clearSessionCookie,
  createSession,
  destroySession,
  listMemberships,
  parseForm,
  previewInvite,
  registerAccount,
  runAction,
  setSessionCookie,
  type ActionResult,
} from '@/server/core';
import { clientKeyFrom } from './_lib/client-key';
import { safeNextPath } from './_lib/next-path';
import { NO_WORKSPACE_MESSAGE } from './_lib/no-workspace';

/** Start a session for someone who has just proven who they are, replacing any earlier one. */
async function startSession(userId: string, workspaceId?: string): Promise<void> {
  const previous = (await cookies()).get(SESSION_COOKIE)?.value;
  if (previous) await destroySession(previous);
  const session = await createSession(userId, { workspaceId, userAgent: (await headers()).get('user-agent') });
  await setSessionCookie(session.token);
}

const signInSchema = z.object({
  email: z.string({ error: 'Enter your email address.' }).max(254, 'Enter your email address.'),
  password: z.string({ error: 'Enter your password.' }).max(200, 'That email and password do not match.'),
  next: z.string().max(512).optional(),
});

/**
 * Sign in. Wrong email and wrong password give the same message (from `authenticate`), and
 * repeated failures are refused for a while per email and per caller address.
 *
 * An account with no workspace left (removed from its last one) gets a plain answer instead
 * of a session: the console needs a workspace, and would only send the person back here.
 * This is checked after the password, so it tells nothing to someone who does not know it.
 */
export async function signInAction(_previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(signInSchema, formData);
    const user = await authenticate(input.email, input.password, { clientKey: clientKeyFrom(await headers()) });
    if ((await listMemberships(user.id)).length === 0) {
      throw new AppError('no_workspace', NO_WORKSPACE_MESSAGE, 403);
    }
    await startSession(user.id);
    redirect(safeNextPath(input.next));
  });
}

const registerSchema = z.object({
  name: z.string({ error: 'Enter your name.' }),
  email: z.string({ error: 'Enter your email address.' }),
  password: z.string({ error: 'Choose a password.' }),
  workspaceName: z.string({ error: 'Name your workspace.' }),
});

/** Create an account and its workspace, then sign in. Core decides whether sign-up is open. */
export async function registerAction(_previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(registerSchema, formData);
    const { user, workspace } = await registerAccount(input);
    await startSession(user.id, workspace.id);
    redirect('/app');
  });
}

const acceptInviteSchema = z.object({
  token: z.string({ error: 'This invitation link is not valid.' }).max(200, 'This invitation link is not valid.'),
  name: z.string().optional(),
  password: z.string({ error: 'Enter a password.' }).max(200, 'Use a shorter password.'),
});

/**
 * Accept an invitation.
 *
 * - The invited email has no account: create it with the name and password given, sign in.
 * - It has one: the password given must be that account's. It is checked first, so a wrong
 *   password does not use up the invitation.
 *
 * A session is only ever started for an account whose password was set or checked here.
 */
export async function acceptInviteAction(_previous: ActionResult<null> | null, formData: FormData): Promise<ActionResult<null>> {
  return runAction(async () => {
    const input = parseForm(acceptInviteSchema, formData);
    const invite = await previewInvite(input.token);
    if (!invite) {
      throw new AppError('invite_not_found', 'This invitation can no longer be used. Ask the workspace owner for a new one.', 404);
    }

    if (invite.hasAccount) {
      const user = await authenticate(invite.email, input.password, { clientKey: clientKeyFrom(await headers()) });
      const accepted = await acceptInvite(input.token, {}, { userId: user.id });
      await startSession(user.id, accepted.workspaceId);
      redirect('/app');
    }

    const accepted = await acceptInvite(input.token, { name: input.name, password: input.password });
    if (!accepted.created) {
      // An account for this email appeared after the page was loaded. The password typed here
      // was not checked against it, so do not sign in: the membership is attached, and the
      // person signs in with that account's own password.
      redirect('/login?notice=account-exists');
    }
    await startSession(accepted.user.id, accepted.workspaceId);
    redirect('/app');
  });
}

/** Sign out: end the session on the server, drop the cookie, go to sign-in. */
export async function signOutAction(): Promise<void> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) await destroySession(token);
  await clearSessionCookie();
  redirect('/login');
}
