import { AutoRefresh } from '@/app/(studio)/app/_lib/auto-refresh';
import type { ChecklistItem, StoryboardScene } from '@/db/types';
import { getValidApproval, type Ctx } from '@/server/core';
import {
  getPresenterVersion,
  getQualityReview,
  getRenderPresenterClips,
  getScriptRevision,
  listRenders,
  lookOf,
  presenterClipsOf,
  previewPresenterRender,
  type CampaignDetail,
  type CreativeSummary,
  type Render,
  type RenderPresenterClip,
} from '@/server/creative';
import type { IdentityHandle } from '@/server/providers/presenter-video';
import { ActionForm, Callout, Card, Chip, ConfirmButton, DataTable, EmptyState, EvidenceLabel, Money, Select, StatusChip, SubmitButton, Timestamp, type Column } from '@/ui';
import { FRAMING_LABEL } from '../../presenters/_parts/labels';
import { Still } from '../../presenters/_parts/media';
import { approveRenderAction, cancelRenderAction, rejectRenderAction, rerunQualityAction, setChecklistItemAction } from '../actions';
import { seconds } from '../_lib';
import { CreativePicker } from './creative-picker';
import { PresenterClips } from './presenter-clips';

const HOLD_LABEL: Record<string, string> = {
  insufficient: 'Not enough budget left this month',
  no_budget: 'No budget approved for this month',
  missing_quote: 'No usable quote',
  missing_bill: 'An earlier job has not reported its cost',
  campaign_cap: 'Campaign spending limit reached',
  presenter_failed: 'A presenter shot was not made',
  presenter_moderated: 'A presenter shot was stopped by moderation',
  presenter_generation_unknown: 'A presenter shot’s outcome is unknown',
  cancelled: 'Cancelled while its presenter shots were being made',
};

/** Holds that come from a presenter shot: the clips already made were paid, the composition was not. */
const PRESENTER_HOLDS = new Set(['presenter_failed', 'presenter_moderated', 'presenter_generation_unknown', 'cancelled']);

/** Renders still on their way: the tab refreshes itself until they end. */
const MOVING = new Set(['preparing', 'queued', 'rendering']);

/** The renderer itself was simulated (a stand-in clip without FFmpeg), not only the presenter clips in it. */
function placeholderRender(r: Render): boolean {
  if (typeof r.settings.rendererSimulated === 'boolean') return r.settings.rendererSimulated;
  // Renders made before the two were stored apart.
  return r.settings.simulated === true && r.settings.presenterSimulated !== true;
}

/** What to do while no render is finished, from the newest attempt: one set of instructions, never two. */
function noRenderYet(attempt: Render | null, revisionApproved: boolean): string {
  const hold = attempt ? String(attempt.settings.holdCode ?? '') : '';
  if (attempt && MOVING.has(attempt.status)) return 'The first render is on its way. It appears here when it is composed.';
  if (attempt?.status === 'blocked' && hold === 'cancelled') {
    return 'The last render was cancelled while its presenter shots were being made, so the video was not composed. Clips already made are kept: choose “Render video” on the Scripts tab to compose it.';
  }
  if (attempt?.status === 'blocked' && PRESENTER_HOLDS.has(hold)) {
    return 'The video was not composed because a presenter shot was not made. Use the choices for that shot above (try it again, or use the name card instead); clips already made are kept for the next attempt.';
  }
  if (attempt?.status === 'blocked') return 'The last render is on hold, so nothing was composed or spent; the reason is under All render attempts. Once it is solved, choose “Render video” on the Scripts tab.';
  if (attempt?.status === 'failed') return 'The last render failed, so there is no video yet; the reason is under All render attempts. Choose “Render video” on the Scripts tab to try again.';
  if (attempt?.status === 'cancelled') return 'The last render was cancelled before it was composed. Choose “Render video” on the Scripts tab to render it again.';
  if (revisionApproved) return 'The script is approved: choose “Render video” on the Scripts tab. The budget is reserved first; a render that does not fit waits on hold.';
  return 'Approve the script on the Scripts tab, then render it. The budget is reserved first; a render that does not fit waits on hold.';
}

/**
 * The continuity check's files: each clip's stills at 10, 50 and 90 % beside the approved
 * keyframe it started from, and the front and side references (presenter-video design §8).
 * Owners and editors can open them.
 */
export function ContinuityEvidence({
  item,
  clips,
  storyboard,
  look,
  canOpen,
}: {
  item: ChecklistItem;
  clips: RenderPresenterClip[];
  storyboard: StoryboardScene[];
  /** The approved look the clips were made with. */
  look: IdentityHandle | null;
  canOpen: boolean;
}) {
  const ids = item.evidence?.assetIds ?? [];
  if (ids.length === 0) return null;
  const references = (look?.references ?? []).filter((r) => ids.includes(r.assetId)).map((r) => ({ assetId: r.assetId, label: r.role === 'front' ? 'Front' : r.role === 'side' ? 'Side' : 'Reference' }));
  const rows = clips.flatMap((c) => {
    const stills = (c.generation?.stillAssetIds ?? []).filter((a) => ids.includes(a));
    if (stills.length === 0) return [];
    const index = storyboard.findIndex((s) => s.id === c.sceneId);
    const framing = storyboard[index]?.visual.presenter?.framing;
    const keyframe = framing ? look?.keyframes[framing] : undefined;
    return [{ sceneId: c.sceneId, label: index >= 0 ? `Scene ${index + 1}` : `Scene ${c.sceneId}`, framing, keyframe: keyframe && ids.includes(keyframe.assetId) ? keyframe : null, stills }];
  });
  const shown = new Set([...references.map((r) => r.assetId), ...rows.flatMap((r) => [...(r.keyframe ? [r.keyframe.assetId] : []), ...r.stills])]);
  const others = ids.filter((a) => !shown.has(a));
  return (
    <div className="mt-3 space-y-3" aria-label="Approved references beside the clip stills">
      {rows.map((row) => (
        <div key={row.sceneId}>
          <p className="text-xs font-semibold text-slate">
            {row.label}
            {row.framing ? `, ${FRAMING_LABEL[row.framing].toLowerCase()}` : ''}: the approved keyframe, then the clip at 10, 50 and 90 %
          </p>
          <ul className="mt-1 grid max-w-sm grid-cols-4 gap-1.5">
            <li>{row.keyframe ? <Still assetId={row.keyframe.assetId} alt={`${row.label}: approved keyframe`} canOpen={canOpen} size="fill" caption="Keyframe" /> : null}</li>
            {row.stills.map((assetId, i) => (
              <li key={assetId}>
                <Still assetId={assetId} alt={`${row.label}: clip still at ${['10', '50', '90'][i] ?? '?'} %`} canOpen={canOpen} size="fill" caption={`${['10', '50', '90'][i] ?? '?'} %`} />
              </li>
            ))}
          </ul>
        </div>
      ))}
      {references.length > 0 || others.length > 0 ? (
        <div>
          <p className="text-xs font-semibold text-slate">Approved references</p>
          <ul className="mt-1 grid max-w-sm grid-cols-4 gap-1.5">
            {references.map((r) => (
              <li key={r.assetId}>
                <Still assetId={r.assetId} alt={`${r.label} reference`} canOpen={canOpen} size="fill" caption={r.label} />
              </li>
            ))}
            {others.map((assetId) => (
              <li key={assetId}>
                <Still assetId={assetId} alt="Reference" canOpen={canOpen} size="fill" />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-sm text-slate">Compare face, hair, clothes, hands, skin tone and colors with the references, and check that no shot shows text, a product, a screen or a logo.</p>
    </div>
  );
}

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
  // The newest attempt with generated presenter shots (it may still be preparing, or blocked).
  const attempt = renders[0] ?? null;
  const attemptClips = attempt && presenterClipsOf(attempt).length > 0 ? await getRenderPresenterClips(ctx, attempt.id) : [];
  const attemptRevision = attemptClips.length > 0 && attempt ? await getScriptRevision(ctx, attempt.scriptRevisionId) : null;
  const attemptApproved = attemptRevision ? Boolean(await getValidApproval(ctx, 'script_revision', attemptRevision.id, attemptRevision.contentHash)) : false;
  // A blocked attempt can be tried again: quote it the way the request will (nothing is reserved here).
  const retry = canEdit && attempt?.status === 'blocked' && attemptApproved && attemptRevision ? await previewPresenterRender(ctx, attemptRevision.id) : null;
  const latestClips = latest && latest.id !== attempt?.id && presenterClipsOf(latest).length > 0 ? await getRenderPresenterClips(ctx, latest.id) : latest && latest.id === attempt?.id ? attemptClips : [];
  const moving = renders.some((r) => MOVING.has(r.status)) || Boolean(latest && latest.status === 'succeeded' && !review);
  const latestRevision = latestClips.length > 0 && latest ? (latest.id === attempt?.id ? attemptRevision : await getScriptRevision(ctx, latest.scriptRevisionId)) : null;
  // The look the clips were made with: the references and keyframes the continuity check compares against.
  const lookVersionId = latestClips.find((c) => c.generation)?.generation?.presenterVersionId;
  const lookVersion = lookVersionId ? await getPresenterVersion(ctx, lookVersionId) : null;
  const latestLook = lookVersion ? lookOf(lookVersion.version) : null;

  const columns: Column<Render>[] = [
    { key: 'attempt', header: 'Attempt', primary: true, cell: (r) => `Attempt ${String(r.settings.attempt ?? '—')}` },
    { key: 'status', header: 'Status', cell: (r) => <StatusChip status={r.status} /> },
    {
      key: 'detail',
      header: 'Detail',
      long: true,
      cell: (r) =>
        r.status === 'blocked'
          ? PRESENTER_HOLDS.has(String(r.settings.holdCode))
            ? `${HOLD_LABEL[String(r.settings.holdCode)]}. ${r.error ?? ''} The video was not composed; clips already made are kept for the next attempt.`
            : `${HOLD_LABEL[String(r.settings.holdCode)] ?? 'On hold'} (${String(r.settings.holdCode ?? 'hold')}). ${r.error ?? ''} Nothing was spent.`
          : r.status === 'preparing'
            ? `Making ${presenterClipsOf(r).length} presenter ${presenterClipsOf(r).length === 1 ? 'clip' : 'clips'} before the video is composed.`
            : r.status === 'failed'
            ? `Failed: ${r.error ?? 'unknown error'}`
            : r.status === 'succeeded'
              ? `${seconds(r.durationMs)}, ${r.width ?? '—'}×${r.height ?? '—'}${placeholderRender(r) ? ', simulated placeholder' : r.settings.presenterSimulated === true ? ', simulated presenter shots (never published)' : ''}`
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
        canEdit && (r.status === 'queued' || r.status === 'rendering' || r.status === 'preparing') ? (
          <ConfirmButton
            action={cancelRenderAction.bind(null, campaign.id, r.id)}
            title="Cancel this render?"
            body={
              r.status === 'preparing'
                ? 'The composition reservation is released and clips not sent yet are cancelled. Clips already sent keep going (they are paid) and are reused by the next attempt.'
                : 'A queued render releases its reservation. A render already running stops; whatever the renderer reports it cost so far is kept.'
            }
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
      <AutoRefresh active={moving} label="Updating while the render and its checks run…" />
      {attempt && attemptClips.length > 0 && attempt.id !== latest?.id ? (
        <PresenterClips
          ctx={ctx}
          campaignId={campaign.id}
          attemptNo={typeof attempt.settings.attempt === 'number' ? attempt.settings.attempt : null}
          renderStatus={attempt.status}
          revision={attemptRevision}
          revisionApproved={attemptApproved}
          retry={retry}
          clips={attemptClips}
          canEdit={canEdit}
        />
      ) : null}
      {latest ? (
        <Card title={`Latest render of ${creative.code}`} actions={approved ? <Chip tone="done">Approved</Chip> : <StatusChip status={latest.status} />}>
          {simulated && latest.settings.presenterSimulated === true ? (
            <Callout tone="warning" title="Simulated presenter shots" className="mb-4">
              The presenter shots of this video come from the simulator (no Higgsfield or xAI key was used), so the video is never published. Make the look with a live service to
              publish.
            </Callout>
          ) : simulated ? (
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
          {noRenderYet(attempt, creative.currentRevision?.status === 'approved')}
        </EmptyState>
      )}

      {latest && latestClips.length > 0 ? (
        <PresenterClips
          ctx={ctx}
          campaignId={campaign.id}
          attemptNo={typeof latest.settings.attempt === 'number' ? latest.settings.attempt : null}
          renderStatus={latest.status}
          revision={latestRevision}
          revisionApproved={false}
          clips={latestClips}
          canEdit={canEdit}
        />
      ) : null}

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
                  {item.note ? <p className="text-sm text-slate [overflow-wrap:anywhere]">{item.note}</p> : null}
                  {item.key === 'presenter_continuity' ? <ContinuityEvidence item={item} clips={latestClips} storyboard={latestRevision?.storyboard ?? []} look={latestLook} canOpen={canEdit} /> : null}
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
