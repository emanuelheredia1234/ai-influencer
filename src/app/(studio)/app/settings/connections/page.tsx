import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { configuredAppUrl } from '@/lib/env';
import type { ConnectionMode } from '@/server/providers/types';
import { connectionsOverview, type ConnectionRow, type CredentialForm } from '@/server/operations';
import { ActionForm, Callout, Card, Chip, ConfirmButton, CopyButton, PageHeader, SubmitButton, TextField, Timestamp, type ChipTone } from '@/ui';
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

/**
 * What the owner should know before adding a realistic presenter key: both services are paid
 * APIs with their own accounts, what each is best at, Higgsfield's training opt-out, and the
 * address Higgsfield's completion notices are sent to.
 */
function PresenterVideoNotes({ workspaceId }: { workspaceId: string }) {
  const base = configuredAppUrl();
  const webhook = base?.startsWith('https://') ? `${base}/api/webhooks/presenter-video?workspace=${encodeURIComponent(workspaceId)}` : null;
  return (
    <div className="space-y-3 text-[0.9375rem] leading-6 text-ink">
      <p>
        A realistic presenter is a fictional AI person with the same face in every video, made with this workspace&rsquo;s own key. Without a key, videos show the drawn name
        card; a plainly simulated look lets you try the realistic presenter, and the videos it appears in are never published.
      </p>
      <p className="text-slate">
        A live look also needs a language model key (Anthropic or Gemini, on this page): it checks every description and spoken line for real people and anyone under 18
        before Higgsfield or xAI is paid. Without one, only the simulated look is offered.
      </p>
      <Callout tone="warning" title="Separate paid API accounts">
        Both are paid APIs, billed by each service to an API account of its own. A Higgsfield website plan does not include API access: the API has its own account and a prepaid
        US-dollar balance (open.higgsfield.ai). A consumer Grok subscription does not include xAI API usage either: the API is billed to an xAI API account (console.x.ai). Each step is
        quoted and reserved from this month&rsquo;s budget before it is sent.
      </Callout>
      <dl className="space-y-2">
        <div>
          <dt className="font-semibold">Higgsfield (key ID:secret)</dt>
          <dd className="text-slate">
            Best for a trained look (Soul ID) and talking shots that follow the exact approved line: the studio speaks the line, Higgsfield moves the lips to it. Requests can be safely
            resent and completion notices are signed. Speech needs an xAI key: without one, Higgsfield presenter shots are silent and the captions carry the words.
          </dd>
        </div>
        <div>
          <dt className="font-semibold">Grok (xAI)</dt>
          <dd className="text-slate">
            One key does everything: stills, talking clips with lip sync in a fixed preset voice, and spoken lines in the same voice. Every result reports what it was billed. The words
            come from the prompt, so the quality review asks you to check that the presenter says exactly the approved line.
          </dd>
        </div>
      </dl>
      <p className="text-slate">
        In the Higgsfield console, turn on <span className="font-semibold text-ink">Exclude data from training</span> (it is off by default). Reveal the webhook signing secret
        (whsec_…) there and paste it below; until then the studio checks for results by polling.
      </p>
      {webhook ? (
        <div className="space-y-1">
          <p className="text-sm font-semibold">Completion notices</p>
          <p className="num break-all rounded-lg border border-line bg-mist px-3 py-2 text-sm">{webhook}</p>
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton value={webhook} label="Copy the address" />
            <span className="text-sm text-slate">The studio sends this address with every Higgsfield request; nothing else to set up there.</span>
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate">
          No public HTTPS address is configured (APP_URL), so Higgsfield results are collected by polling. Once the app is published, notices go to /api/webhooks/presenter-video.
        </p>
      )}
      <p className="text-sm text-slate">
        Paid attempts per shot, the dollar rate and the composing cost are on{' '}
        <Link href="/app/settings#presenter-video" className="text-violet underline underline-offset-2">
          Settings
        </Link>
        .
      </p>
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
                  {row.key === 'presenter_video' && !overview.isDemo ? <PresenterVideoNotes workspaceId={ctx.workspaceId} /> : null}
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
