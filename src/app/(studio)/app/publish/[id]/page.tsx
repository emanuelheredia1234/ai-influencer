import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { CHANNEL_LABEL, STATUS_LABEL, getPublication, type PublicationDetail } from '@/server/distribution';
import {
  ActionForm,
  Callout,
  Card,
  Chip,
  ConfirmButton,
  CopyButton,
  DataTable,
  EvidenceLabel,
  KeyValueRows,
  PageHeader,
  Select,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import {
  approvePublicationAction,
  cancelScheduleAction,
  checkNowAction,
  draftReplyAction,
  editPublicationAction,
  markVerifiedAction,
  releasePublicationAction,
  resolveUnclearAction,
  setReplyStatusAction,
} from '../actions';

export const metadata: Metadata = { title: 'Publication' };

const MODE_LABEL = { export: 'Export (posted by the owner)', direct: 'Direct through Upload-Post', scheduled: 'Scheduled through Upload-Post' } as const;

function localInputValue(at: Date | null, timeZone: string): string | undefined {
  if (!at) return undefined;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function short(value: string | null | undefined, n = 12): string | null {
  if (!value) return null;
  return value.length > n ? `${value.slice(0, n)}…` : value;
}

/** One release record: what was approved, where it went and what happened (C5, D3, F5). */
export default async function PublicationPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageCtx();
  const { id } = await params;
  if (!/^pub_[a-z2-7]{16}$/.test(id)) notFound();
  const detail = await getPublication(ctx, id);
  if (!detail) notFound();
  const { publication: p } = detail;
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const platform = (p.providerResult.platform ?? null) as Record<string, unknown> | null;
  const accessTest = (p.providerResult.accessTest ?? null) as { ok?: boolean; note?: string } | null;
  const editable = canEdit && !p.isAccessTest && ['draft', 'awaiting_approval', 'approved'].includes(p.status);
  const inInbox = p.status === 'exported' && Boolean(p.providerResult.inInbox);
  const title = `${detail.creative ? `${detail.creative.campaignCode} ${detail.creative.code}` : 'Video'} on ${CHANNEL_LABEL[p.channel]}`;

  const metricColumns: Column<PublicationDetail['metrics'][number]>[] = [
    { key: 'at', header: 'Captured', primary: true, cell: (m) => <Timestamp at={m.capturedAt} timeZone={tz} /> },
    { key: 'views', header: 'Views', numeric: true, cell: (m) => m.views?.toLocaleString('en-US') ?? null },
    { key: 'likes', header: 'Likes', numeric: true, cell: (m) => m.likes?.toLocaleString('en-US') ?? null },
    { key: 'comments', header: 'Comments', numeric: true, cell: (m) => m.comments?.toLocaleString('en-US') ?? null },
    { key: 'shares', header: 'Shares', numeric: true, cell: (m) => m.shares?.toLocaleString('en-US') ?? null },
    { key: 'label', header: 'Evidence', cell: (m) => <EvidenceLabel kind={m.label} /> },
  ];
  const historyColumns: Column<PublicationDetail['activity'][number]>[] = [
    { key: 'when', header: 'When', cell: (a) => <Timestamp at={a.createdAt} timeZone={tz} /> },
    { key: 'what', header: 'What happened', primary: true, long: true, cell: (a) => a.summary },
    { key: 'who', header: 'By', cell: (a) => (a.actorType === 'user' ? 'Person' : a.actorType === 'webhook' ? 'Upload-Post' : 'Studio') },
  ];
  const approvalColumns: Column<PublicationDetail['approvals'][number]>[] = [
    { key: 'requested', header: 'Requested', cell: (a) => <Timestamp at={a.requestedAt} timeZone={tz} /> },
    { key: 'status', header: 'Status', primary: true, cell: (a) => <StatusChip status={a.status} /> },
    { key: 'hash', header: 'Version', cell: (a) => <span className="num text-sm">{short(a.contentHash)}</span> },
    { key: 'note', header: 'Note', long: true, cell: (a) => a.expiredReason ?? a.note ?? null },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/publish', label: 'Publish' }}
        eyebrow={p.isAccessTest ? 'Private access test' : 'Publication'}
        title={title}
        chip={detail.unclear ? <Chip tone="held">Unclear</Chip> : inInbox ? <Chip tone="review">In TikTok inbox</Chip> : <StatusChip status={p.status} label={STATUS_LABEL[p.status]} />}
        description={MODE_LABEL[p.mode]}
      />
      <div className="space-y-4">
        {detail.unclear ? (
          <Callout tone="held" title="Publication outcome unclear">
            Upload-Post did not answer when the video was sent, and neither the request id nor the publication id finds it. Open {detail.account ? detail.account.label : 'the account'} and look for the post. The studio will not send it again on its own.
          </Callout>
        ) : null}
        {!detail.unclear && detail.holds.length > 0 ? (
          <Callout tone="held" title="On hold">
            {detail.holds.map((h) => h.reason).join(' ')}
          </Callout>
        ) : null}
        {p.status === 'failed' && p.lastError ? (
          <Callout tone="held" title="Not posted">
            {p.lastError}
          </Callout>
        ) : null}
        {inInbox ? (
          <Callout tone="warning" title="Waiting in the TikTok inbox">
            TikTok delivered the video as a draft. Finish the post in the TikTok app (caption, privacy and disclosure), then record its link below.
          </Callout>
        ) : null}
        {p.status === 'exported' && !inInbox ? (
          <Callout tone="info" title="Exported, not verified">
            Post it on {CHANNEL_LABEL[p.channel]} with the text and link below, then record the live post’s link. Until then it counts as exported, not published.
          </Callout>
        ) : null}
        {accessTest ? (
          <Callout tone={accessTest.ok ? 'success' : 'held'} title={accessTest.ok ? 'Access test passed' : 'Access test failed'}>
            {accessTest.note}
          </Callout>
        ) : null}

        <Card title="Release record">
          <KeyValueRows
            rows={[
              { label: 'Video', value: detail.creative ? `${detail.creative.campaignCode} ${detail.creative.code} · ${detail.creative.title}` : null },
              { label: 'Render', value: detail.render ? <span className="num text-sm">{short(detail.render.renderHash, 16)}</span> : null, hint: 'Hash of the approved video file.' },
              { label: 'Channel', value: CHANNEL_LABEL[p.channel] },
              { label: 'Account', value: detail.account ? detail.account.label : p.connectedAccountId ? 'Removed account' : 'None (export)' },
              { label: 'Placement', value: <span className="num">{p.placementCode}</span>, hint: detail.rule.linkBehavior },
              {
                label: 'Tracked link',
                value: detail.link ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="num [overflow-wrap:anywhere]">/go/{detail.link.slug}</span>
                    <span className="text-sm text-slate">({detail.link.code}{detail.link.kind === 'profile_shared' ? ', shared profile link' : ''})</span>
                    <CopyButton value={`/go/${detail.link.slug}`} label="Copy" />
                  </span>
                ) : null,
              },
              { label: 'Scheduled for', value: p.scheduledAt ? <Timestamp at={p.scheduledAt} timeZone={tz} /> : null },
              { label: 'Title', value: p.title },
              { label: 'Post text', value: p.postText ? <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{p.postText}</span> : null },
              { label: 'On-screen disclosure', value: p.disclosure.onScreenLabel },
              { label: 'Spend', value: 'No per-post charge', hint: 'Posting through Upload-Post is not billed per post in the studio budget.' },
            ]}
          />
        </Card>

        <Card title="Disclosure checks" eyebrow="Three independent checks">
          <ul className="space-y-3">
            {detail.disclosure.map((c) => (
              <li key={c.key} className="flex flex-col gap-1 sm:flex-row sm:items-start sm:gap-3">
                <Chip tone={c.ok ? 'done' : 'held'}>{c.ok ? 'PASS' : 'MISSING'}</Chip>
                <div>
                  <p className="font-medium text-ink">{c.label}</p>
                  <p className="text-sm leading-6 text-slate">{c.note}</p>
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Approval" eyebrow="Bound to one version" padded={false}>
          <div className="px-4 pt-4 sm:px-5">
            <KeyValueRows
              rows={[
                { label: 'Current version', value: <span className="num text-sm [overflow-wrap:anywhere]">{p.contentHash}</span>, hint: 'Hash of text, video, account, channel, placement, link, time, disclosure and options.' },
                { label: 'Covered by an approval', value: p.isAccessTest ? 'Not needed for a private test' : detail.approvalValid ? <Chip tone="done">Yes</Chip> : <Chip tone="review">No</Chip> },
              ]}
            />
          </div>
          {detail.approvals.length > 0 ? <DataTable caption="Approval history" columns={approvalColumns} rows={detail.approvals} rowKey={(a) => a.id} /> : null}
        </Card>

        {canEdit ? (
          <Card title="Actions">
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
              {p.status === 'awaiting_approval' && isOwner ? (
                <ConfirmButton action={approvePublicationAction.bind(null, p.id)} title="Approve this exact version?" body="Any later edit expires this approval." confirmLabel="Approve" icon="check">
                  Approve
                </ConfirmButton>
              ) : null}
              {p.status === 'approved' ? (
                <ConfirmButton
                  action={releasePublicationAction.bind(null, p.id)}
                  title={p.mode === 'export' ? 'Mark as exported?' : 'Release through Upload-Post?'}
                  body={p.mode === 'export' ? 'You post it yourself, then record the link.' : 'The studio rechecks the destination and sources first; a change holds the post instead of publishing it.'}
                  confirmLabel={p.mode === 'export' ? 'Mark exported' : 'Release'}
                  icon="send"
                >
                  {p.mode === 'export' ? 'Export' : 'Release'}
                </ConfirmButton>
              ) : null}
              {p.mode === 'scheduled' && ['scheduled', 'approved', 'awaiting_approval', 'queued'].includes(p.status) ? (
                <ConfirmButton
                  action={cancelScheduleAction.bind(null, p.id)}
                  title="Cancel this scheduled post?"
                  body="Nothing will be posted. Within a minute of the scheduled time it is too late."
                  confirmLabel="Cancel post"
                  confirmVariant="danger"
                  variant="danger"
                >
                  Cancel schedule
                </ConfirmButton>
              ) : null}
              {p.providerResult.sent && !['verified', 'cancelled', 'failed'].includes(p.status) ? (
                <ConfirmButton action={checkNowAction.bind(null, p.id)} title="Check with Upload-Post now?" body="Reads the current status by request id, then by publication id. Nothing is sent." confirmLabel="Check now" variant="quiet" icon="swap">
                  Check now
                </ConfirmButton>
              ) : null}
            </div>
          </Card>
        ) : null}

        {detail.unclear && isOwner ? (
          <Card title="Record what you found" eyebrow="Owner">
            <ActionForm action={resolveUnclearAction}>
              <input type="hidden" name="id" value={p.id} />
              <Select
                name="outcome"
                label="On the account"
                options={[
                  { value: 'posted', label: 'The post is there' },
                  { value: 'not_posted', label: 'The post is not there' },
                ]}
                placeholder="Choose"
                required
              />
              <TextField name="postUrl" type="url" label="Post link" optional hint="When the post is there." />
              <TextField name="note" label="Note" optional maxLength={300} />
              <div>
                <SubmitButton>Record</SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : null}

        <Card title="Provider" eyebrow="Upload-Post" id="verify">
          <KeyValueRows
            rows={[
              { label: 'Request id', value: <span className="num text-sm [overflow-wrap:anywhere]">{p.idempotencyKey}</span>, hint: 'Sent as request id and Idempotency-Key on every send; a repeat never makes a second post.' },
              { label: 'Accepted as', value: p.providerRequestId ? <span className="num text-sm [overflow-wrap:anywhere]">{p.providerRequestId}</span> : null },
              { label: 'Scheduled job', value: p.providerJobId ? <span className="num text-sm [overflow-wrap:anywhere]">{p.providerJobId}</span> : null },
              { label: 'Platform result', value: platform && typeof platform.state === 'string' ? <StatusChip status={platform.state} label={platform.state.replace('_', ' ')} /> : null },
              { label: 'Post id', value: p.platformPostId ? <span className="num text-sm [overflow-wrap:anywhere]">{p.platformPostId}</span> : null },
              {
                label: 'Post link',
                value: p.platformUrl ? (
                  <a href={p.platformUrl} target="_blank" rel="noopener noreferrer" className="text-violet underline [overflow-wrap:anywhere]">
                    {p.platformUrl}
                  </a>
                ) : null,
              },
              { label: 'Sent', value: p.submittedAt ? <Timestamp at={p.submittedAt} timeZone={tz} /> : null },
              { label: 'Published', value: p.publishedAt ? <Timestamp at={p.publishedAt} timeZone={tz} /> : null },
              { label: 'Verified', value: p.verifiedAt ? <Timestamp at={p.verifiedAt} timeZone={tz} /> : null },
              { label: 'Attempts', value: p.attempts },
            ]}
          />
          {canEdit && (p.status === 'exported' || p.status === 'published') && !p.isAccessTest ? (
            <div className="mt-4 border-t border-line pt-4">
              <ActionForm action={markVerifiedAction} successMessage="Recorded.">
                <input type="hidden" name="id" value={p.id} />
                <TextField name="postUrl" type="url" label="Live post link" hint="Open the post on a phone, then paste its link." required />
                <TextField name="note" label="Note" optional maxLength={300} />
                <div>
                  <SubmitButton icon="check">Mark verified</SubmitButton>
                </div>
              </ActionForm>
            </div>
          ) : null}
        </Card>

        {editable ? (
          <Card title="Edit" eyebrow="Needs a fresh approval">
            <ActionForm action={editPublicationAction} successMessage="Saved. The approval was renewed as a request.">
              <input type="hidden" name="id" value={p.id} />
              <TextField name="title" label="Title" defaultValue={p.title} maxLength={100} required />
              <TextArea name="postText" label="Post text" defaultValue={p.postText} rows={4} maxLength={2200} optional />
              {p.mode === 'scheduled' ? (
                <TextField name="scheduledAt" type="datetime-local" label="Scheduled time" defaultValue={localInputValue(p.scheduledAt, tz)} hint={`In ${tz}.`} required />
              ) : null}
              <div>
                <SubmitButton variant="secondary">Save edit</SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : null}

        {!p.isAccessTest ? (
          <Card title="Platform numbers" eyebrow="Reported by the platform" padded={false}>
            <DataTable caption="Platform numbers" columns={metricColumns} rows={detail.metrics} rowKey={(m) => m.id} mobile="scroll" empty="No numbers reported yet. They stay blank until the platform reports them." />
          </Card>
        ) : null}

        {!p.isAccessTest && canEdit ? (
          <Card title="Reply drafts" eyebrow="Never posted by the studio">
            <ActionForm action={draftReplyAction} resetOnSuccess successMessage="Draft ready below.">
              <input type="hidden" name="id" value={p.id} />
              <TextArea name="comment" label="Viewer comment" rows={3} maxLength={2000} hint="Names, handles, emails and links are removed before anything is stored." required />
              <div>
                <SubmitButton variant="secondary">Draft a reply</SubmitButton>
              </div>
            </ActionForm>
            {detail.replies.length > 0 ? (
              <ul className="mt-4 space-y-3">
                {detail.replies.map((r) => (
                  <li key={r.id} className="rounded-lg border border-line p-3">
                    <p className="text-sm text-slate">Comment: {r.question}</p>
                    <p className="mt-1 text-ink">{r.draft}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {r.status === 'used' ? <Chip tone="done">Used</Chip> : null}
                      <CopyButton value={r.draft} label="Copy" />
                      {r.status === 'draft' ? (
                        <>
                          <ConfirmButton action={setReplyStatusAction.bind(null, p.id, r.id, 'used')} title="Mark as posted by you?" confirmLabel="Mark used" variant="quiet" size="sm">
                            Mark used
                          </ConfirmButton>
                          <ConfirmButton action={setReplyStatusAction.bind(null, p.id, r.id, 'discarded')} title="Discard this draft?" confirmLabel="Discard" variant="quiet" size="sm">
                            Discard
                          </ConfirmButton>
                        </>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>
        ) : null}

        <Card title="History" padded={false}>
          <DataTable caption="History" columns={historyColumns} rows={detail.activity} rowKey={(a) => a.id} empty="Nothing recorded yet." />
        </Card>
      </div>
    </>
  );
}
