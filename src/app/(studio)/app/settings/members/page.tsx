import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { Role } from '@/db/types';
import { listInvites, listMembers, type Member, type PendingInvite } from '@/server/core';
import { ActionForm, Callout, Card, ConfirmButton, DataTable, PageHeader, Select, SubmitButton, TextField, Timestamp, type Column } from '@/ui';
import { inviteMemberAction, revokeInviteAction } from './actions';
import { InviteResult } from './invite-result';

export const metadata: Metadata = { title: 'Members' };

const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' };

const ROLE_OPTIONS = [
  { value: 'editor', label: 'Editor: drafts and edits' },
  { value: 'viewer', label: 'Viewer: read-only' },
  { value: 'owner', label: 'Owner: full control' },
];

/**
 * Members and invitations. A working page from the shell so that invitations can be created
 * at all; the operations domain owns `/app/settings/**` and may replace it.
 */
export default async function MembersPage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const members = await listMembers(ctx);
  const invites = isOwner ? await listInvites(ctx) : [];

  const memberColumns: Column<Member>[] = [
    {
      key: 'name',
      header: 'Name',
      primary: true,
      cell: (member) => (
        <>
          {member.name}
          {member.userId === ctx.actor.id ? <span className="font-normal text-slate"> (you)</span> : null}
        </>
      ),
    },
    { key: 'email', header: 'Email', cell: (member) => member.email },
    { key: 'role', header: 'Role', cell: (member) => ROLE_LABEL[member.role] },
    { key: 'joined', header: 'Joined', cell: (member) => <Timestamp at={member.joinedAt} timeZone={timeZone} mode="date" /> },
    {
      key: 'lastLogin',
      header: 'Last sign-in',
      cell: (member) => (member.lastLoginAt ? <Timestamp at={member.lastLoginAt} timeZone={timeZone} /> : null),
    },
  ];

  const inviteColumns: Column<PendingInvite>[] = [
    { key: 'email', header: 'Email', primary: true, cell: (invite) => invite.email },
    { key: 'role', header: 'Role', cell: (invite) => ROLE_LABEL[invite.role] },
    { key: 'expires', header: 'Expires', cell: (invite) => <Timestamp at={invite.expiresAt} timeZone={timeZone} mode="date" /> },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (invite) => (
        <ConfirmButton
          action={revokeInviteAction.bind(null, invite.id)}
          title={`Withdraw the invitation for ${invite.email}?`}
          body="The link you sent stops working. You can invite them again later."
          confirmLabel="Withdraw invitation"
          confirmVariant="danger"
          size="sm"
        >
          Withdraw
        </ConfirmButton>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/settings', label: 'Settings' }}
        title="Members"
        description="People who can open this workspace. Owners decide and approve, editors draft and edit, viewers read."
      />
      <div className="space-y-4">
        <Card title="People" padded={false}>
          <DataTable caption="Members of this workspace" columns={memberColumns} rows={members} rowKey={(member) => member.userId} />
        </Card>

        {isOwner ? (
          <>
            <Card title="Invite someone">
              <ActionForm action={inviteMemberAction} resetOnSuccess aria-label="Invite someone">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_15rem]">
                  <TextField
                    name="email"
                    type="email"
                    label="Email"
                    hint="They sign up or sign in with this address."
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                  />
                  <Select name="role" label="Role" hint="You can invite another owner." defaultValue="editor" options={ROLE_OPTIONS} />
                </div>
                <InviteResult />
                <div>
                  <SubmitButton icon="mail" pendingLabel="Creating the link…">
                    Create invitation link
                  </SubmitButton>
                </div>
              </ActionForm>
            </Card>

            <Card title="Pending invitations" padded={false}>
              <DataTable
                caption="Invitations that have not been answered"
                columns={inviteColumns}
                rows={invites}
                rowKey={(invite) => invite.id}
                empty="No invitation is waiting for an answer."
              />
            </Card>
          </>
        ) : (
          <Callout tone="info" title="Only an owner can invite people">
            Ask an owner of this workspace to send the invitation.
          </Callout>
        )}
      </div>
    </>
  );
}
