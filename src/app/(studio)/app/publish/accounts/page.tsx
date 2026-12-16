import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { CHANNEL_RULES, listAccounts, listPublishingProfiles, publicationFormOptions, publishingConnection, type AccountView } from '@/server/distribution';
import {
  ActionForm,
  Callout,
  Card,
  Checkbox,
  Chip,
  ConfirmButton,
  DataTable,
  KeyValueRows,
  PageHeader,
  Select,
  StatusChip,
  SubmitButton,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import { accessTestAction, connectLinkAction, createProfileAction, syncAccountsAction } from './actions';
import { ConnectLinkResult } from './connect-link';

export const metadata: Metadata = { title: 'Publishing accounts' };

const MODE_LABEL = { live: 'Live', test: 'Not checked yet', simulated: 'Simulator', error: 'Key rejected' } as const;

/** Upload-Post connection, profiles, accounts, access tests and channel rules (REQUIREMENTS D1, D2). */
export default async function PublishAccountsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const query = await searchParams;
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const [connection, accounts, options] = await Promise.all([publishingConnection(ctx), listAccounts(ctx), isOwner ? publicationFormOptions(ctx) : null]);
  let profiles: { username: string; platforms: string[] }[] = [];
  let profileError: string | null = null;
  try {
    profiles = (await listPublishingProfiles(ctx)).map((p) => ({ username: p.username, platforms: p.accounts.map((a) => a.platform) }));
  } catch (error) {
    profileError = error instanceof Error ? error.message : 'Upload-Post could not be reached.';
  }
  const renders = options?.creatives ?? [];

  const columns: Column<AccountView>[] = [
    { key: 'account', header: 'Account', primary: true, cell: (a) => `${a.platformLabel} ${a.handle ? `@${a.handle}` : ''}`.trim() },
    { key: 'profile', header: 'Profile', cell: (a) => <span className="num text-sm">{a.profile}</span> },
    { key: 'status', header: 'Connection', cell: (a) => <StatusChip status={a.status} label={a.needsReauth ? 'Reconnect' : undefined} /> },
    {
      key: 'direct',
      header: 'Direct publishing',
      cell: (a) =>
        a.directPublish ? (
          <span className="flex flex-col gap-1">
            <Chip tone="done">On</Chip>
            <span className="text-sm text-slate">
              Proven <Timestamp at={new Date(a.directPublish.provenAt)} timeZone={tz} mode="date" />
            </span>
          </span>
        ) : (
          <Chip tone="neutral">{a.rule.accessTest.supported ? 'Off: test first' : 'Export only'}</Chip>
        ),
    },
    { key: 'test', header: 'Last test', long: true, cell: (a) => (a.lastTest ? `${a.lastTest.ok ? 'Passed' : 'Failed'}: ${a.lastTest.note ?? ''}` : null) },
    {
      key: 'actions',
      header: 'Access test',
      actions: true,
      long: true,
      cell: (a) => {
        if (!a.rule.accessTest.supported) return <span className="text-sm text-slate">{a.rule.accessTest.note}</span>;
        if (!isOwner) return <span className="text-sm text-slate">The owner runs the test.</span>;
        if (a.status !== 'connected') return <span className="text-sm text-slate">Reconnect it first.</span>;
        if (a.planAllowsPosting === false) return <span className="text-sm text-slate">Needs a paid Upload-Post plan.</span>;
        if (renders.length === 0) return <span className="text-sm text-slate">Approve a video first.</span>;
        return (
          <ActionForm action={accessTestAction} successMessage="Test sent. The result appears here once the platform answers.">
            <input type="hidden" name="accountId" value={a.id} />
            <Select name="renderId" label="Approved video" options={renders.map((r) => ({ value: r.renderId, label: r.label }))} />
            {a.platform === 'tiktok' ? (
              <Select
                name="mode"
                label="TikTok test"
                defaultValue="private"
                options={[
                  { value: 'private', label: '“Only me” post' },
                  { value: 'draft', label: 'Inbox draft (checks the connection only; direct posting stays off)' },
                ]}
              />
            ) : null}
            <div>
              <SubmitButton size="sm" variant="secondary" icon="lock">
                Run private test
              </SubmitButton>
            </div>
          </ActionForm>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/publish', label: 'Publish' }}
        title="Publishing accounts"
        description="Upload-Post posts for the studio. Each account gets direct publishing only after a private test proves the action, visibility, disclosure and returned status."
        actions={
          canEdit ? (
            <ConfirmButton action={syncAccountsAction} title="Check accounts with Upload-Post?" body="Reads the profiles and connected accounts. A different account under the same profile loses its proof." confirmLabel="Check accounts" variant="secondary" icon="swap">
              Check accounts
            </ConfirmButton>
          ) : undefined
        }
      />
      <div className="space-y-4">
        {query.connected ? (
          <Callout tone="info" title="Back from Upload-Post">
            Press “Check accounts” to read what was connected. The studio never trusts the return link alone.
          </Callout>
        ) : null}

        <Card title="Upload-Post connection">
          <KeyValueRows
            rows={[
              { label: 'Mode', value: <Chip tone={connection.mode === 'live' ? 'done' : connection.mode === 'error' ? 'held' : 'neutral'}>{MODE_LABEL[connection.mode]}</Chip> },
              { label: 'Status', value: connection.detail },
              { label: 'Key', value: connection.masked ? <span className="num">{connection.masked}</span> : null, hint: connection.source === 'environment' ? 'From the deployment.' : connection.source === 'workspace' ? 'Saved in this workspace.' : undefined },
              { label: 'Next step', value: connection.action ?? null },
            ]}
          />
          <p className="mt-3 text-sm leading-6 text-slate">The API key is entered on Settings → Connections by an owner. It never leaves the server.</p>
        </Card>

        <Card title="Profiles" eyebrow="Upload-Post">
          {profileError ? (
            <Callout tone="warning" title="Profiles could not be read">
              {profileError}
            </Callout>
          ) : profiles.length === 0 ? (
            <p className="text-[0.9375rem] leading-6 text-slate">No publishing profile yet. A profile holds one account per platform.</p>
          ) : (
            <ul className="space-y-1">
              {profiles.map((p) => (
                <li key={p.username} className="text-[0.9375rem] text-ink">
                  <span className="num">{p.username}</span> <span className="text-slate">· {p.platforms.length > 0 ? p.platforms.join(', ') : 'no account connected'}</span>
                </li>
              ))}
            </ul>
          )}
          {isOwner ? (
            <div className="mt-4 grid gap-6 border-t border-line pt-4 md:grid-cols-2">
              <ActionForm action={createProfileAction} resetOnSuccess successMessage="Profile created.">
                <TextField name="username" label="New profile name" hint="Letters, digits, _, @ or -. It cannot be renamed later." autoComplete="off" spellCheck={false} required />
                <div>
                  <SubmitButton variant="secondary" icon="plus">
                    Create profile
                  </SubmitButton>
                </div>
              </ActionForm>
              {profiles.length > 0 ? (
                <ActionForm action={connectLinkAction}>
                  <Select name="profile" label="Connect accounts to" options={profiles.map((p) => ({ value: p.username, label: p.username }))} />
                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium text-ink">Platforms</legend>
                    <Checkbox name="platforms[]" value="tiktok" label="TikTok" defaultChecked />
                    <Checkbox name="platforms[]" value="instagram" label="Instagram" defaultChecked />
                    <Checkbox name="platforms[]" value="youtube" label="YouTube" defaultChecked />
                  </fieldset>
                  <ConnectLinkResult />
                  <div>
                    <SubmitButton icon="link">Create connect link</SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
            </div>
          ) : null}
        </Card>

        <Card title="Connected accounts" padded={false}>
          <DataTable
            caption="Connected accounts"
            columns={columns}
            rows={accounts}
            rowKey={(a) => a.id}
            empty="No account is connected yet. Create a profile, connect accounts, then check them."
          />
        </Card>

        <Card title="Channel rules" eyebrow="What each channel needs">
          <div className="grid gap-4 md:grid-cols-2">
            {Object.values(CHANNEL_RULES).map((r) => (
              <section key={r.channel} className="rounded-lg border border-line p-4">
                <h3 className="font-heading text-base font-semibold text-ink">{r.label}</h3>
                <dl className="mt-2 space-y-2 text-sm leading-6">
                  <div>
                    <dt className="font-medium text-ink">Release rule</dt>
                    <dd className="text-slate">{r.releaseRule}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-ink">Fallback</dt>
                    <dd className="text-slate">{r.fallback}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-ink">Link</dt>
                    <dd className="text-slate">{r.linkBehavior}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-ink">Private test</dt>
                    <dd className="text-slate">{r.accessTest.supported ? `${r.accessTest.mode}: ${r.accessTest.note}` : r.accessTest.note}</dd>
                  </div>
                  <div>
                    <dt className="font-medium text-ink">Pilot default</dt>
                    <dd className="text-slate">{r.pilotDefault}</dd>
                  </div>
                  {r.requirements.length > 0 ? (
                    <div>
                      <dt className="font-medium text-ink">Also</dt>
                      <dd>
                        <ul className="list-disc space-y-1 pl-5 text-slate">
                          {r.requirements.map((q) => (
                            <li key={q}>{q}</li>
                          ))}
                        </ul>
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </section>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}
