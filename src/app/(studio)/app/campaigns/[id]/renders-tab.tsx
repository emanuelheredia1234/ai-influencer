import type { ChecklistItem } from '@/db/types';
import { getValidApproval, type Ctx } from '@/server/core';
import { getQualityReview, listRenders, type CampaignDetail, type CreativeSummary, type Render } from '@/server/creative';
import { ActionForm, Callout, Card, Chip, ConfirmButton, DataTable, EmptyState, EvidenceLabel, Money, Select, StatusChip, SubmitButton, Timestamp, type Column } from '@/ui';
import { approveRenderAction, cancelRenderAction, rejectRenderAction, rerunQualityAction, setChecklistItemAction } from '../actions';
import { seconds } from '../_lib';
import { CreativePicker } from './creative-picker';

const HOLD_LABEL: Record<string, string> = {
  insufficient: 'Not enough budget left this month',
  no_budget: 'No budget approved for this month',
  missing_quote: 'No usable quote',
  missing_bill: 'An earlier job has not reported its cost',
  campaign_cap: 'Campaign spending limit reached',
};

function ItemStatus({ item }: { item: ChecklistItem }) {
  const tone = item.status === 'pass' ? 'done' : item.status === 'fail' ? 'held' : item.status === 'na' ? 'neutral' : 'review';
  const label = item.status === 'pass' ? 'Pass' : item.status === 'fail' ? 'Fail' : item.status === 'na' ? 'Not applicable' : 'To check';
  return <Chip tone={tone}>{label}</Chip>;
}

export async function RendersTab({ ctx, campaign, creative }: { ctx: Ctx; campaign: CampaignDetail; creative: CreativeSummary | null }) {
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  if (!creative) return <CreativePicker campaign={campaign} creative={null} tab="renders" />;
  const renders = await listRenders(ctx, { creativeId: creative.id });
  const latest = renders.find((r) => r.status === 'succeeded' || r.status === 'rejected') ?? null;
  const review = latest ? await getQualityReview(ctx, { renderId: latest.id }) : null;
  const approved = latest?.renderHash ? await getValidApproval(ctx, 'render', latest.id, latest.renderHash) : null;
  const simulated = latest?.settings.simulated === true;

  const columns: Column<Render>[] = [
    { key: 'attempt', header: 'Attempt', primary: true, cell: (r) => `Attempt ${String(r.settings.attempt ?? '—')}` },
    { key: 'status', header: 'Status', cell: (r) => <StatusChip status={r.status} /> },
    {
      key: 'detail',
      header: 'Detail',
      long: true,
      cell: (r) =>
        r.status === 'blocked'
          ? `${HOLD_LABEL[String(r.settings.holdCode)] ?? 'On hold'} (${String(r.settings.holdCode ?? 'hold')}). ${r.error ?? ''} Nothing was spent.`
          : r.status === 'failed'
            ? `Failed: ${r.error ?? 'unknown error'}`
            : r.status === 'succeeded'
              ? `${seconds(r.durationMs)}, ${r.width ?? '—'}×${r.height ?? '—'}${r.settings.simulated ? ', simulated placeholder' : ''}`
              : null,
    },
    {
      key: 'cost',
      header: 'Cost',
      numeric: true,
      cell: (r) => (
        <span className="inline-flex items-center gap-1.5">
          <Money minor={r.actualCostMinor} currency={campaign.currency} />
          {r.actualCostMinor !== null ? <EvidenceLabel kind={r.settings.costBasis === 'billed' ? 'observed' : 'modeled'} /> : null}
        </span>
      ),
    },
    { key: 'when', header: 'Requested', cell: (r) => <Timestamp at={r.createdAt} timeZone={tz} /> },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (r) =>
        canEdit && (r.status === 'queued' || r.status === 'rendering') ? (
          <ConfirmButton
            action={cancelRenderAction.bind(null, campaign.id, r.id)}
            title="Cancel this render?"
            body="A queued render releases its reservation. A render already running stops; whatever the renderer reports it cost so far is kept."
            confirmLabel="Cancel render"
            confirmVariant="danger"
            size="sm"
          >
            Cancel
          </ConfirmButton>
        ) : null,
    },
  ];

  return (
    <div className="space-y-4">
      <CreativePicker campaign={campaign} creative={creative} tab="renders" />
      {latest ? (
        <Card title={`Latest render of ${creative.code}`} actions={approved ? <Chip tone="done">Approved</Chip> : <StatusChip status={latest.status} />}>
          {simulated ? (
            <Callout tone="warning" title="Simulated placeholder clip" className="mb-4">
              FFmpeg was not available, so this is a short stand-in clip, not the storyboard. It is never published.
            </Callout>
          ) : null}
          {latest.videoAssetId && !canEdit ? (
            // Video files are served to owners and editors only; viewers see the first scene.
            <figure className="mx-auto w-full max-w-[320px]">
              {/* eslint-disable-next-line @next/next/no-img-element -- private, generated on demand by /api/media/still */}
              <img
                src={`/api/media/still/${latest.scriptRevisionId}?scene=0&w=360`}
                alt={`First scene of ${creative.code}`}
                width={180}
                height={320}
                loading="lazy"
                className="mx-auto h-auto w-full max-w-[180px] rounded border border-line bg-mist"
              />
              <figcaption className="mt-2 text-center text-xs text-slate">Only owners and editors can play the video. This is a still of its first scene.</figcaption>
            </figure>
          ) : latest.videoAssetId ? (
            <video
              controls
              playsInline
              preload="metadata"
              poster={latest.thumbnailAssetId ? `/api/media/${latest.thumbnailAssetId}` : undefined}
              className="mx-auto aspect-[9/16] w-full max-w-[320px] rounded-lg border border-line bg-ink"
            >
              <source src={`/api/media/${latest.videoAssetId}`} type="video/mp4" />
              {latest.captionsVttAssetId ? <track kind="captions" src={`/api/media/${latest.captionsVttAssetId}`} srcLang="en" label="Captions" default /> : null}
            </video>
          ) : null}
          <p className="num mt-3 break-all text-xs text-slate">Render hash {latest.renderHash ?? '—'}</p>
          {isOwner && latest.status === 'succeeded' ? (
            <div className="mt-4 flex flex-wrap gap-2">
              {!approved ? (
                <ConfirmButton
                  action={approveRenderAction.bind(null, campaign.id, latest.id)}
                  title={`Approve this render of ${creative.code}?`}
                  body="The video becomes approved for export and release. The approval belongs to these exact bytes."
                  confirmLabel="Approve render"
                  confirmVariant="primary"
                  variant="primary"
                  disabled={review?.status !== 'passed'}
                >
                  Approve render
                </ConfirmButton>
              ) : null}
              <ConfirmButton
                action={rejectRenderAction.bind(null, campaign.id, latest.id)}
                title="Reject this render?"
                body="It stays private and can never be exported or published. Its cost is kept."
                confirmLabel="Reject render"
                confirmVariant="danger"
                variant="quiet"
              >
                Reject
              </ConfirmButton>
            </div>
          ) : null}
        </Card>
      ) : (
        <EmptyState icon="file" title="No finished render yet">
          Approve the script on the Scripts tab, then render it. The budget is reserved first; a render that does not fit waits on hold.
        </EmptyState>
      )}

      {review ? (
        <Card title="Quality review" actions={<StatusChip status={review.status} />}>
          {review.blockingIssue ? (
            <Callout tone="held" title="Blocking issue" className="mb-4">
              {review.blockingIssue}
            </Callout>
          ) : review.status === 'passed' ? (
            <Callout tone="success" className="mb-4">
              Every check passed. The owner can approve the render.
            </Callout>
          ) : null}
          <ul className="divide-y divide-line">
            {review.checklist.map((item) => (
              <li key={item.key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">
                    {item.label} {item.automated ? <span className="text-xs font-normal text-slate">(automatic)</span> : null}
                  </p>
                  {item.note ? <p className="text-sm text-slate">{item.note}</p> : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <ItemStatus item={item} />
                  {!item.automated && canEdit && latest?.status === 'succeeded' ? (
                    <ActionForm action={setChecklistItemAction} className="flex items-end gap-2">
                      <input type="hidden" name="campaignId" value={campaign.id} />
                      <input type="hidden" name="reviewId" value={review.id} />
                      <input type="hidden" name="key" value={item.key} />
                      <Select
                        name="status"
                        label={<span className="sr-only">Result for {item.label}</span>}
                        defaultValue={item.status}
                        options={[
                          { value: 'pending', label: 'To check' },
                          { value: 'pass', label: 'Pass' },
                          { value: 'fail', label: 'Fail' },
                          ...(item.key === 'audio_rights' ? [{ value: 'na', label: 'Not applicable (no audio)' }] : []),
                        ]}
                      />
                      <SubmitButton size="sm" variant="secondary" pendingLabel="Saving…">
                        Save
                      </SubmitButton>
                    </ActionForm>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          {canEdit && latest?.status === 'succeeded' ? (
            <ActionForm action={rerunQualityAction} successMessage="Automatic checks ran again." className="mt-4">
              <input type="hidden" name="campaignId" value={campaign.id} />
              <input type="hidden" name="renderId" value={latest.id} />
              <div>
                <SubmitButton variant="secondary" size="sm" pendingLabel="Checking…">
                  Run automatic checks again
                </SubmitButton>
              </div>
            </ActionForm>
          ) : null}
        </Card>
      ) : latest ? (
        <Callout tone="info">The quality check is running. Reload in a moment.</Callout>
      ) : null}

      <Card title="All render attempts" padded={false}>
        <DataTable caption="Render attempts" columns={columns} rows={renders} rowKey={(r) => r.id} empty="No render has been requested." />
      </Card>
    </div>
  );
}
