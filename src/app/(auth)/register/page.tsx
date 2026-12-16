import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getOptionalCtx } from '@/server/core';
import { ActionForm, Callout, LinkButton, SubmitButton, TextField } from '@/ui';
import { registerAction } from '../actions';
import { signupState } from '../_lib/signup';

export const metadata: Metadata = { title: 'Create an account' };

export default async function RegisterPage() {
  if (await getOptionalCtx()) redirect('/app');
  const signup = await signupState();

  if (!signup.open) {
    return (
      <>
        <h1 className="text-2xl font-semibold leading-8">Sign-up is closed</h1>
        <p className="mt-2 text-[0.9375rem] leading-6 text-slate">
          This studio already has its owner account, and the first account is the only one that can be created here.
          Everyone else joins by invitation: ask the workspace owner to send you an invitation link from Settings, Members.
        </p>
        <Callout tone="info" className="mt-4" title="Running this studio yourself?">
          Set the environment variable <code className="num">ALLOW_SIGNUP=true</code> and restart the app to let more people
          create their own account and workspace. Leave it unset to keep sign-up closed.
        </Callout>
        <div className="mt-5">
          <LinkButton href="/login" block>
            Go to sign in
          </LinkButton>
        </div>
      </>
    );
  }

  return (
    <>
      <h1 className="text-2xl font-semibold leading-8">{signup.firstAccount ? 'Create the first account' : 'Create an account'}</h1>
      <p className="mt-1 text-[0.9375rem] leading-6 text-slate">
        {signup.firstAccount
          ? 'This account owns the new workspace. After it exists, sign-up closes and other people join by invitation, unless ALLOW_SIGNUP is set for this deployment.'
          : 'You get your own workspace and become its owner.'}
      </p>

      <ActionForm action={registerAction} className="mt-5 flex flex-col gap-4" aria-label="Create an account">
        <TextField name="name" label="Your name" autoComplete="name" maxLength={80} required />
        <TextField name="email" type="email" label="Email" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
        <TextField
          name="password"
          type="password"
          label="Password"
          hint="At least 10 characters."
          autoComplete="new-password"
          minLength={10}
          required
        />
        <TextField
          name="workspaceName"
          label="Workspace name"
          hint="Usually your business or brand. You can change it later."
          autoComplete="organization"
          maxLength={80}
          required
        />
        <SubmitButton block pendingLabel="Creating your workspace…">
          Create account and workspace
        </SubmitButton>
      </ActionForm>

      <p className="mt-6 border-t border-line pt-4 text-sm leading-6 text-slate">
        Already have an account?{' '}
        <Link href="/login" className="font-semibold text-violet underline underline-offset-2">
          Sign in
        </Link>
        .
      </p>
    </>
  );
}
