import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import {
  CHANNEL_LABEL,
  CHANNEL_RULES,
  STATUS_LABEL,
  listPublications,
  publicationFormOptions,
  viewsByCreative,
  type PublicationSummary,
} from '@/server/distribution';
import {
  ActionForm,
  Callout,
  Card,
  Chip,
  ConfirmButton,
  DataTable,
  EmptyState,
  EvidenceLabel,
  LinkButton,
  PageHeader,
  Select,
  StatTiles,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import { approvePublicationAction, cancelScheduleAction, createPublicationAction, refreshMetricsAction, releasePublicationAction } from './actions';

export const metadata: Metadata = { title: 'Publish' };

const MODE_LABEL = { export: 'Export', direct: 'Direct', scheduled: 'Scheduled' } as const;

function statusCell(p: PublicationSummary) {
  if (p.unclear) return <Chip tone="held">Unclear</Chip>;
  if (p.status === 'exported' && p.providerResult.inInbox) return <Chip tone="review">In TikTok inbox</Chip>;
  return <StatusChip status={p.status} label={STATUS_LABEL[p.status]} />;
}

/** Publications with their status and the one next action each (REQUIREMENTS C5, D1–D4). */
export default async function PublishPage() {
  const ctx = await getPageCtx();
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const [rows, options, views] = await Promise.all([listPublications(ctx, { limit: 200 }), canEdit ? publicationFormOptions(ctx) : null, viewsByCreative(ctx)]);

  const count = (pred: (p: PublicationSummary) => boolean) => rows.filter(pred).length;
  const labelOfCreative = new Map(rows.map((r) => [r.creativeId, r.creative ? `${r.creative.campaignCode} ${r.creative.code}` : r.creativeId]));

  const action = (p: PublicationSummary) => {
    if (p.unclear || p.status === 'on_hold' || p.status === 'failed') {
      return (
        <LinkButton href={`/app/publish/${p.id}`} size="sm" variant="secondary">
          Review
        </LinkButton>
      );
    }
    if (p.status === 'awaiting_approval' && isOwner) {
      return (
        <ConfirmButton
          action={approvePublicationAction.bind(null, p.id)}
          title="Approve this exact version?"
          body="The approval covers this text, video, account, link, time and disclosure. Any edit needs a fresh approval."
          confirmLabel="Approve"
          size="sm"
        >
          Approve
        </ConfirmButton>
      );
    }
    if (p.status === 'approved' && canEdit) {
      return (
        <ConfirmButton
          action={releasePublicationAction.bind(null, p.id)}
          title={p.mode === 'export' ? 'Mark as exported?' : 'Release through Upload-Post?'}
          body={
            p.mode === 'export'
              ? 'You post it yourself. It stays “exported” until someone records the live post’s link.'
              : `The studio sends it to ${p.accountLabel ?? CHANNEL_LABEL[p.channel]}${p.mode === 'scheduled' ? ' for the scheduled time' : ' now'}. It checks the destination first.`
          }
          confirmLabel={p.mode === 'export' ? 'Mark exported' : 'Release'}
          size="sm"
          icon="send"
        >
          {p.mode === 'export' ? 'Export' : 'Release'}
        </ConfirmButton>
      );
    }
    if (p.status === 'scheduled' && canEdit) {
      return (
        <ConfirmButton
          action={cancelScheduleAction.bind(null, p.id)}
          title="Cancel this scheduled post?"
          body="Upload-Post deletes the scheduled job. Nothing is posted. Close to the scheduled time it may be too late."
          confirmLabel="Cancel post"
          confirmVariant="danger"
          variant="quiet"
          size="sm"
        >
          Cancel
        </ConfirmButton>
      );
    }
    if (p.status === 'exported' || p.status === 'published') {
      return (
        <LinkButton href={`/app/publish/${p.id}#verify`} size="sm" variant="quiet">
          {p.status === 'exported' ? 'Record link' : 'Open'}
        </LinkButton>
      );
    }
    return (
      <LinkButton href={`/app/publish/${p.id}`} size="sm" variant="quiet">
        Open
      </LinkButton>
    );
  };

  const columns: Column<PublicationSummary>[] = [
    {
      key: 'post',
      header: 'Post',
      primary: true,
      cell: (p) => (
        <Link href={`/app/publish/${p.id}`} className="text-violet underline-offset-2 hover:underline">
          {p.creative ? `${p.creative.campaignCode} ${p.creative.code}` : 'Video'} · {p.placementCode}
        </Link>
      ),
    },
    { key: 'where', header: 'Where', cell: (p) => `${CHANNEL_LABEL[p.channel]}${p.accountLabel ? ` · ${p.accountLabel}` : ''}` },
    { key: 'mode', header: 'Release', cell: (p) => MODE_LABEL[p.mode] },
    { key: 'status', header: 'Status', cell: statusCell },
    {
      key: 'when',
      header: 'When',
      cell: (p) => <Timestamp at={p.verifiedAt ?? p.publishedAt ?? p.scheduledAt ?? null} timeZone={tz} />,
    },
    { key: 'actions', header: 'Action', actions: true, align: 'right', cell: action },
  ];

  const viewColumns: Column<(typeof views)[number]>[] = [
    { key: 'creative', header: 'Video', primary: true, cell: (v) => labelOfCreative.get(v.creativeId) ?? v.creativeId },
    { key: 'views', header: 'Views', numeric: true, cell: (v) => v.views.toLocaleString('en-US') },
    { key: 'likes', header: 'Likes', numeric: true, cell: (v) => (v.likes === null ? null : v.likes.toLocaleString('en-US')) },
    { key: 'posts', header: 'Posts', numeric: true, cell: (v) => v.publications },
    { key: 'label', header: 'Evidence', cell: (v) => <EvidenceLabel kind={v.label} /> },
    { key: 'at', header: 'As of', cell: (v) => <Timestamp at={v.capturedAt} timeZone={tz} /> },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Publish"
        description="Each post is approved for one exact version: text, video, account, link, time and disclosure. Direct publishing is on per account, only after a private test proved it."
        actions={
          <LinkButton href="/app/publish/accounts" variant="secondary" icon="shield">
            Accounts
          </LinkButton>
        }
      />
      <div className="space-y-4">
        <StatTiles
          tiles={[
            { label: 'Awaiting approval', value: count((p) => p.status === 'awaiting_approval'), tone: 'dark' },
            { label: 'Scheduled', value: count((p) => p.status === 'scheduled') },
            { label: 'Live or verified', value: count((p) => p.status === 'published' || p.status === 'verified'), hint: 'Exported posts count once their link is recorded.' },
            { label: 'Needs a person', value: count((p) => p.unclear || p.status === 'on_hold' || p.status === 'failed') },
          ]}
        />

        {rows.some((p) => p.unclear) ? (
          <Callout tone="held" title="A publication’s outcome is unclear">
            Upload-Post did not answer and the post could not be found. The studio will not send it again. Check the account, then record what you found.
          </Callout>
        ) : null}

        <Card title="Publications" padded={false}>
          <DataTable
            caption="Publications"
            columns={columns}
            rows={rows}
            rowKey={(p) => p.id}
            empty={
              <EmptyState variant="plain" icon="send" title="Nothing prepared yet">
                Prepare a post from an approved video below. It starts as an export you post yourself; direct publishing needs a proven account.
              </EmptyState>
            }
          />
        </Card>

        {options ? (
          <Card title="Prepare a post" eyebrow="Needs owner approval">
            {options.creatives.length === 0 ? (
              <p className="text-[0.9375rem] leading-6 text-slate">No video has an approved render yet. Approve a render on its campaign first.</p>
            ) : (
              <ActionForm action={createPublicationAction} aria-label="Prepare a post">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Select name="creativeId" label="Video" options={options.creatives.map((c) => ({ value: c.id, label: c.label }))} required />
                  <Select
                    name="channel"
                    label="Channel"
                    defaultValue="tiktok"
                    options={Object.values(CHANNEL_RULES).map((r) => ({ value: r.channel, label: r.label }))}
                    hint="Where the clickable link goes follows the channel rules on Accounts."
                  />
                  <Select
                    name="connectedAccountId"
                    label="Account"
                    optional
                    placeholder="None (export)"
                    options={options.accounts.map((a) => ({ value: a.id, label: `${a.platformLabel} · ${a.handle ? `@${a.handle}` : a.profile}${a.directPublish ? '' : ' (export only)'}` }))}
                  />
                  <Select
                    name="mode"
                    label="Release"
                    defaultValue="export"
                    options={[
                      { value: 'export', label: 'Export: I post it myself' },
                      { value: 'direct', label: 'Direct: post through Upload-Post' },
                      { value: 'scheduled', label: 'Scheduled: post later (cancellable)' },
                    ]}
                  />
                  <TextField name="placementCode" label="Placement code" defaultValue="P1" hint="Short code for traces, e.g. P1." required />
                  <TextField name="scheduledAt" type="datetime-local" label="Scheduled time" optional hint={`In ${tz}. Needed for scheduled posts.`} />
                  <TextField name="title" label="Title" maxLength={100} hint="YouTube title; at most 100 characters." required className="sm:col-span-2" />
                  <TextArea name="postText" label="Post text" rows={4} maxLength={2200} optional className="sm:col-span-2" hint="Caption or description. Keep the ad and AI presenter disclosure." />
                  <TextField
                    name="destinationUrl"
                    type="url"
                    label="Destination"
                    optional
                    className="sm:col-span-2"
                    hint="Only when the campaign has no landing page or checkout link. Opened once to check it."
                  />
                </div>
                <div>
                  <SubmitButton icon="send" pendingLabel="Preparing…">
                    Prepare and ask for approval
                  </SubmitButton>
                </div>
              </ActionForm>
            )}
          </Card>
        ) : null}

        <Card
          title="Platform views per video"
          eyebrow="Reported by the platforms"
          padded={false}
          actions={
            canEdit ? (
              <ConfirmButton
                action={refreshMetricsAction}
                title="Read the latest views?"
                body="The studio asks Upload-Post for each live post’s numbers, staying within its limit of 100 reads per 5 minutes."
                confirmLabel="Refresh views"
                variant="quiet"
                size="sm"
                icon="activity"
              >
                Refresh
              </ConfirmButton>
            ) : undefined
          }
        >
          <DataTable
            caption="Platform views per video"
            columns={viewColumns}
            rows={views}
            rowKey={(v) => v.creativeId}
            empty="No platform has reported views yet. Views stay blank until a live post is measured."
          />
        </Card>
      </div>
    </>
  );
}
