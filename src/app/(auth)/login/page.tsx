import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getOptionalCtx } from '@/server/core';
import { ActionForm, Callout, SubmitButton, TextField } from '@/ui';
import { signInAction } from '../actions';
import { safeNextPath } from '../_lib/next-path';
import { NO_WORKSPACE_MESSAGE, signedInWithoutWorkspace } from '../_lib/no-workspace';
import { signupState } from '../_lib/signup';

export const metadata: Metadata = { title: 'Sign in' };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  // Only a path on this site survives; see safeNextPath.
  const next = safeNextPath(first(params.next));
  if (await getOptionalCtx()) redirect(next);
  const signup = await signupState();
  const noWorkspace = await signedInWithoutWorkspace();

  return (
    <>
      <h1 className="text-2xl font-semibold leading-8">Sign in</h1>
      <p className="mt-1 text-[0.9375rem] leading-6 text-slate">Use the email and password of your studio account.</p>

      {first(params.notice) === 'account-exists' ? (
        <Callout tone="info" className="mt-4" title="You already have an account">
          The invitation was added to it. Sign in with that account&rsquo;s password to open the workspace.
        </Callout>
      ) : null}

      {noWorkspace ? (
        <Callout tone="held" className="mt-4" title="No workspace to open">
          {NO_WORKSPACE_MESSAGE}
        </Callout>
      ) : null}

      <ActionForm action={signInAction} className="mt-5 flex flex-col gap-4" aria-label="Sign in">
        <input type="hidden" name="next" value={next} />
        <TextField name="email" type="email" label="Email" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
        <TextField name="password" type="password" label="Password" autoComplete="current-password" required />
        <SubmitButton block pendingLabel="Signing in…">
          Sign in
        </SubmitButton>
      </ActionForm>

      <p className="mt-6 border-t border-line pt-4 text-sm leading-6 text-slate">
        {signup.firstAccount ? (
          <>
            Nobody has an account here yet.{' '}
            <Link href="/register" className="font-semibold text-violet underline underline-offset-2">
              Create the first account
            </Link>
            .
          </>
        ) : signup.open ? (
          <>
            New here?{' '}
            <Link href="/register" className="font-semibold text-violet underline underline-offset-2">
              Create an account and workspace
            </Link>
            .
          </>
        ) : (
          <>No account? Accounts are added by invitation. Ask the workspace owner to send you an invitation link.</>
        )}
      </p>
    </>
  );
}
