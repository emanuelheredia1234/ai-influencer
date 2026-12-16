import type { Metadata } from 'next';
import type { Role } from '@/db/types';
import { previewInvite } from '@/server/core';
import { ActionForm, KeyValueRows, LinkButton, SubmitButton, TextField } from '@/ui';
import { acceptInviteAction } from '../../actions';

export const metadata: Metadata = {
  title: 'Invitation',
  // The address contains a one-time token: keep it out of search engines and Referer headers.
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

const ROLE_MEANING: Record<Role, string> = {
  owner: 'Owner: full control, including approvals, spending and members.',
  editor: 'Editor: can draft and edit. Approvals, spending and members stay with the owner.',
  viewer: 'Viewer: can read everything, cannot change anything.',
};

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = token.length <= 200 ? await previewInvite(token) : null;

  if (!invite) {
    return (
      <>
        <h1 className="text-2xl font-semibold leading-8">This invitation cannot be used</h1>
        <p className="mt-2 text-[0.9375rem] leading-6 text-slate">
          The link has expired, was already used, or was replaced by a newer invitation. Ask the workspace owner to send a
          new one. If you already accepted it, sign in.
        </p>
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
      <h1 className="text-2xl font-semibold leading-8 [overflow-wrap:anywhere]">Join {invite.workspaceName}</h1>
      <p className="mt-1 text-[0.9375rem] leading-6 text-slate">You were invited to this workspace.</p>
      <KeyValueRows
        className="mt-4 border-y border-line"
        rows={[
          { label: 'Workspace', value: invite.workspaceName },
          { label: 'Invited email', value: invite.email },
          { label: 'Your role', value: ROLE_MEANING[invite.role] },
        ]}
      />

      {invite.hasAccount ? (
        <>
          <p className="mt-5 text-[0.9375rem] leading-6 text-slate">
            An account with this email already exists. Enter its password to accept the invitation and sign in.
          </p>
          <ActionForm action={acceptInviteAction} className="mt-4 flex flex-col gap-4" aria-label="Accept invitation">
            <input type="hidden" name="token" value={token} />
            <TextField name="password" type="password" label="Password" autoComplete="current-password" required />
            <SubmitButton block pendingLabel="Joining…">
              Sign in and join
            </SubmitButton>
          </ActionForm>
        </>
      ) : (
        <>
          <p className="mt-5 text-[0.9375rem] leading-6 text-slate">Choose a name and a password to create your account.</p>
          <ActionForm action={acceptInviteAction} className="mt-4 flex flex-col gap-4" aria-label="Accept invitation">
            <input type="hidden" name="token" value={token} />
            <TextField name="name" label="Your name" autoComplete="name" maxLength={80} required />
            <TextField
              name="password"
              type="password"
              label="Password"
              hint="At least 10 characters."
              autoComplete="new-password"
              minLength={10}
              required
            />
            <SubmitButton block pendingLabel="Creating your account…">
              Create account and join
            </SubmitButton>
          </ActionForm>
        </>
      )}
    </>
  );
}
