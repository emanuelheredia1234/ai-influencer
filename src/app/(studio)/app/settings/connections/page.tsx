import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { ConnectionMode } from '@/server/providers/types';
import { connectionsOverview, type ConnectionRow, type CredentialForm } from '@/server/operations';
import { ActionForm, Callout, Card, Chip, ConfirmButton, PageHeader, SubmitButton, TextField, Timestamp, type ChipTone } from '@/ui';
import { removeKeyAction, saveKeyAction, validateConnectionAction } from '../actions';

export const metadata: Metadata = { title: 'Connections' };

const MODE: Record<ConnectionMode, { tone: ChipTone; label: string }> = {
  live: { tone: 'done', label: 'Live' },
  test: { tone: 'review', label: 'Test' },
  simulated: { tone: 'neutral', label: 'Simulated' },
  error: { tone: 'held', label: 'Error' },
};

const SOURCE: Record<ConnectionRow['source'], string> = { workspace: 'Key saved in this workspace', environment: 'Set on the server', none: 'No credential' };

function KeyForm({ cred, timeZone }: { cred: CredentialForm; timeZone: string }) {
  const s = cred.summary;
  return (
    <div className="rounded-lg border border-line p-3">
      <p className="font-semibold leading-6 text-ink">{cred.label}</p>
      <p className="text-sm text-slate">
        {s.configured ? (
          <>
            {s.source === 'workspace' ? 'Saved in this workspace' : 'Set on the server'}: <span className="num">{s.masked}</span>
            {s.updatedAt ? (
              <>
                {' '}
                · <Timestamp at={s.updatedAt} timeZone={timeZone} mode="date" />
              </>
            ) : null}
          </>
        ) : (
          'Not set'
        )}
      </p>
      <ActionForm action={saveKeyAction} resetOnSuccess successMessage="Key saved. Only its last characters are shown." className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end" aria-label={`Save ${cred.label}`}>
        <input type="hidden" name="provider" value={cred.provider} />
        <TextField
          name="secret"
          type="password"
          label={s.source === 'workspace' ? 'Replace key' : 'Paste key'}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          maxLength={500}
          className="sm:flex-1"
          required
        />
        <div className="flex gap-2">
          <SubmitButton size="sm" pendingLabel="Saving…">
            Save
          </SubmitButton>
        </div>
      </ActionForm>
      {s.source === 'workspace' ? (
        <div className="mt-2">
          <ConfirmButton
            action={removeKeyAction.bind(null, cred.provider)}
            title={`Remove the ${cred.label}?`}
            body="The server's own key applies again if there is one; otherwise the simulator takes over."
            confirmLabel="Remove key"
            confirmVariant="danger"
            variant="quiet"
            size="sm"
          >
            Remove key
          </ConfirmButton>
        </div>
      ) : null}
    </div>
  );
}

/** Every provider's status, the database, storage and secret source, and the I3 list. */
export default async function ConnectionsPage() {
  const ctx = await getPageCtx();
  const isOwner = ctx.actor.role === 'owner';
  const timeZone = ctx.workspace.settings.timezone;
  const overview = await connectionsOverview(ctx);

  return (
    <>
      <PageHeader
        back={{ href: '/app/settings', label: 'Settings' }}
        title="Connections"
        description="The outside services this workspace uses, and whether each one is live, on test credentials, simulated or failing. Keys are never shown in full."
      />
      <div className="space-y-4">
        {overview.stillOnTest.length > 0 ? (
          <Callout tone="warning" title={`${overview.stillOnTest.length} ${overview.stillOnTest.length === 1 ? 'connection is' : 'connections are'} still on test credentials or simulators`}>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {overview.stillOnTest.map((r) => (
                <li key={r.role}>
                  <span className="font-semibold">{r.role}</span> ({MODE[r.mode].label.toLowerCase()}): {r.why}
                </li>
              ))}
            </ul>
          </Callout>
        ) : (
          <Callout tone="success" title="Every connection uses live credentials" />
        )}
        {overview.isDemo ? (
          <Callout tone="info" title="This is the sample workspace">
            It always uses simulators: no real payment, post or email can happen here, and keys cannot be added.
          </Callout>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2">
          {overview.rows.map((row) => {
            const keys = overview.credentials.filter((c) => c.connection === row.key);
            return (
              <Card key={row.key} eyebrow={row.role} title={row.label} actions={<Chip tone={MODE[row.mode].tone}>{MODE[row.mode].label}</Chip>}>
                <div className="space-y-3">
                  <p className="text-[0.9375rem] leading-6 text-ink">{row.detail}</p>
                  <p className="text-sm text-slate">
                    {SOURCE[row.source]}
                    {row.masked ? (
                      <>
                        {' '}
                        · <span className="num">{row.masked}</span>
                      </>
                    ) : null}
                  </p>
                  {row.action ? <p className="text-sm text-slate">Next: {row.action}</p> : null}
                  {isOwner && row.canValidate && row.mode !== 'simulated' ? (
                    <ConfirmButton
                      action={validateConnectionAction.bind(null, row.key)}
                      title={`Check the ${row.role.toLowerCase()} connection now?`}
                      body="One small real request is made to the provider and logged."
                      confirmLabel="Check now"
                      variant="secondary"
                      size="sm"
                    >
                      Check connection
                    </ConfirmButton>
                  ) : null}
                  {isOwner && !overview.isDemo && keys.length > 0 ? (
                    <div className="space-y-2">
                      {keys.map((cred) => (
                        <KeyForm key={cred.provider} cred={cred} timeZone={timeZone} />
                      ))}
                    </div>
                  ) : null}
                </div>
              </Card>
            );
          })}
        </div>
        {!isOwner ? (
          <Callout tone="info" title="Only an owner can add or remove keys">
            Ask an owner of this workspace to connect a provider.
          </Callout>
        ) : null}
      </div>
    </>
  );
}
