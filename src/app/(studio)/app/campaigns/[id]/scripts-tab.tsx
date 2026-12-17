import type { ReactNode } from 'react';
import { formatMoney } from '@/lib/money';
import { activeHolds, getValidApproval, resolvePresenterVideoSettings, type Ctx } from '@/server/core';
import {
  diffLines,
  listScriptRevisions,
  previewPresenterRender,
  scriptGateProblems,
  type CampaignDetail,
  type CreativeSummary,
  type PresenterRenderPreview,
  type ScriptRevision,
} from '@/server/creative';
import { ActionForm, Callout, Card, Chip, ConfirmButton, EmptyState, KeyValueRows, StatusChip, SubmitButton, TextArea, TextField, Timestamp, cx } from '@/ui';
import { directionText } from '../../presenters/_parts/labels';
import { AudioPlayer } from '../../presenters/_parts/media';
import { approveScriptAction, editScriptAction, rejectScriptAction, requestDraftAction, requestRenderAction } from '../actions';
import { seconds } from '../_lib';
import { CreativePicker } from './creative-picker';

function fmt(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? String(s) : s.toFixed(1);
}

/** The render's confirmation: what it reserves, with the presenter shots quoted one by one. */
function renderBody(ctx: Ctx, preview: PresenterRenderPreview | null): ReactNode {
  const currency = ctx.workspace.settings.currency;
  const clipCost = ctx.workspace.settings.assumedClipCostMinor;
  if (!preview) {
    return `Up to ${formatMoney(clipCost, currency)} is reserved from this month's budget before the render starts; the actual cost is kept even if it fails. If the budget cannot cover it, the render waits on hold and nothing is spent.`;
  }
  const composition = resolvePresenterVideoSettings(ctx.workspace.settings).localRenderCostMinor;
  const fresh = preview.newClips.length;
  return (
    <>
      <p>
        {preview.shots} generated presenter {preview.shots === 1 ? 'shot' : 'shots'}
        {preview.providerLabel ? ` (${preview.providerLabel}${preview.simulated ? ', simulated: nothing is paid' : ''})` : ''}: {preview.reused} reused at no cost, {fresh} new
        {fresh > 0 ? (
          <>
            , reserved first: up to <strong className="num text-ink">{formatMoney(preview.newClipsMinor, currency)}</strong>
          </>
        ) : null}
        . Composing the video here: up to {formatMoney(composition, currency)}.
      </p>
      {preview.newClips[0] ? <p className="mt-2 text-sm leading-5">{preview.newClips[0].basis}</p> : null}
      {preview.problem ? <p className="mt-2 text-sm font-medium leading-5 text-held">{preview.problem}</p> : null}
      <p className="mt-2 text-sm leading-5">If the budget cannot cover a step, the render waits on hold. Clips already made stay paid and are reused by the next attempt.</p>
    </>
  );
}

function Storyboard({ revision, canListen }: { revision: ScriptRevision; canListen: boolean }) {
  return (
    <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Storyboard scenes">
      {revision.storyboard.map((scene, i) => (
        <li key={scene.id} className="flex flex-col gap-2 rounded-lg border border-line bg-white p-3">
          {/* eslint-disable-next-line @next/next/no-img-element -- private, generated on demand by /api/media/still */}
          <img
            src={`/api/media/still/${revision.id}?scene=${i}&w=360`}
            alt={`Scene ${i + 1}: ${scene.onScreen}`}
            width={180}
            height={320}
            loading="lazy"
            className="mx-auto h-auto w-full max-w-[180px] rounded border border-line bg-mist"
          />
          <p className="num text-xs text-slate">
            {fmt(scene.startMs)}–{fmt(scene.endMs)} s{scene.visual.page ? ` · page ${scene.visual.page}` : ''}
            {scene.showsPrice ? ' · states price' : ''}
          </p>
          {scene.visual.kind === 'presenter_shot' ? (
            <p className="flex flex-col items-start gap-1">
              <Chip tone="review">Presenter shot</Chip>
              <span className="text-xs text-slate">{directionText(scene.visual.presenter)}</span>
            </p>
          ) : scene.visual.kind === 'presenter_card' ? (
            <p>
              <Chip tone="neutral">Name card</Chip>
            </p>
          ) : null}
          <p className="text-sm text-slate">{scene.onScreen}</p>
          <p className="text-sm font-medium text-ink">“{scene.line}”</p>
          {scene.voiceLine ? (
            <div className="space-y-1">
              <p className="text-xs text-slate">Spoken in the presenter&rsquo;s voice ({fmt(scene.voiceLine.durationMs)} s), approved with the script:</p>
              <AudioPlayer assetId={scene.voiceLine.assetId} label={`Spoken line of scene ${i + 1}`} canOpen={canListen} />
            </div>
          ) : null}
          {scene.claimIds.length ? <p className="text-xs text-slate">Relies on {scene.claimIds.length === 1 ? 'one approved claim' : `${scene.claimIds.length} approved claims`}.</p> : null}
        </li>
      ))}
    </ol>
  );
}

function Diff({ before, after }: { before: ScriptRevision; after: ScriptRevision }) {
  const lines = diffLines(before.scriptText, after.scriptText).filter((l) => l.kind !== 'same');
  if (lines.length === 0) return <p className="text-sm text-slate">The script text is the same as revision {before.revisionNo}.</p>;
  return (
    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-line bg-mist p-3 text-xs leading-relaxed">
      {lines.map((l, i) => (
        <span key={i} className={cx('block', l.kind === 'added' ? 'bg-done-tint text-ink' : 'bg-held-tint text-slate line-through')}>
          {l.kind === 'added' ? '+ ' : '− '}
          {l.text}
        </span>
      ))}
    </pre>
  );
}

export async function ScriptsTab({ ctx, campaign, creative }: { ctx: Ctx; campaign: CampaignDetail; creative: CreativeSummary | null }) {
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  if (!creative) return <CreativePicker campaign={campaign} creative={null} tab="scripts" />;
  const revisions = await listScriptRevisions(ctx, creative.id);
  const current = revisions[0] ?? null;
  const previous = revisions[1] ?? null;
  const holds = current ? await activeHolds(ctx, 'script_revision', current.id) : [];
  const approval = current ? await getValidApproval(ctx, 'script_revision', current.id, current.contentHash) : null;
  const problems = current && current.status !== 'superseded' && current.status !== 'rejected' && !approval ? await scriptGateProblems(ctx, current) : [];
  // Generated presenter shots are quoted before the render is confirmed (nothing is reserved here).
  const preview = canEdit && approval && current ? await previewPresenterRender(ctx, current.id) : null;
  const speaks = Boolean(current?.storyboard.some((s) => s.voiceLine));

  return (
    <div className="space-y-4">
      <CreativePicker campaign={campaign} creative={creative} tab="scripts" />
      {!current ? (
        <EmptyState icon="file" title="The storyboard is being drafted">
          The studio writes it from the approved claims and the permitted sample. Reload in a moment.
          {canEdit ? (
            <ActionForm action={requestDraftAction} className="mt-3">
              <input type="hidden" name="campaignId" value={campaign.id} />
              <input type="hidden" name="creativeId" value={creative.id} />
              <div>
                <SubmitButton variant="secondary" pendingLabel="Queuing…">
                  Draft it now
                </SubmitButton>
              </div>
            </ActionForm>
          ) : null}
        </EmptyState>
      ) : (
        <>
          <Card
            title={`${creative.code}, revision ${current.revisionNo}`}
            actions={<StatusChip status={current.status} />}
          >
            <KeyValueRows
              rows={[
                { label: 'Length', value: seconds(current.storyboard.at(-1)?.endMs ?? null) },
                { label: 'Disclosure (every frame, from the first)', value: current.disclosureText || null },
                { label: 'Call to action', value: current.ctaText || null },
                { label: 'Origin', value: current.origin === 'ai' ? 'Drafted by the studio' : current.origin === 'owner' ? 'Edited by a person' : 'Regenerated after an offer change' },
                { label: 'Change note', value: current.changeNote },
                { label: 'Written', value: <Timestamp at={current.createdAt} timeZone={tz} /> },
                {
                  label: 'Approval',
                  value: approval ? (
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <Chip tone="done">Approved</Chip> for this exact version, <Timestamp at={approval.decidedAt} timeZone={tz} />
                    </span>
                  ) : (
                    'Waiting for the owner. Any edit needs a fresh approval.'
                  ),
                },
              ]}
            />
            {holds.length ? (
              <Callout tone="held" title="On hold" className="mt-4">
                {holds.map((h) => h.reason).join(' ')}
              </Callout>
            ) : null}
            {problems.length ? (
              <Callout tone="warning" title="Cannot be approved yet" className="mt-4">
                <ul className="list-disc pl-5">
                  {problems.map((p, i) => (
                    <li key={i}>{p.message}</li>
                  ))}
                </ul>
              </Callout>
            ) : null}
            <div className="mt-4 flex flex-wrap gap-2">
              {isOwner && !approval && current.status !== 'superseded' && current.status !== 'rejected' ? (
                <ActionForm action={approveScriptAction} successMessage="Approved for rendering." className="flex flex-col gap-2">
                  <input type="hidden" name="campaignId" value={campaign.id} />
                  <input type="hidden" name="revisionId" value={current.id} />
                  <div>
                    <SubmitButton icon="check" pendingLabel="Approving…" disabled={holds.length > 0}>
                      Approve script
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
              {canEdit && approval ? (
                <ConfirmButton
                  action={requestRenderAction.bind(null, campaign.id, current.id)}
                  title={`Render ${creative.code} revision ${current.revisionNo}?`}
                  body={renderBody(ctx, preview)}
                  confirmLabel="Reserve and render"
                  confirmVariant="primary"
                  variant="primary"
                >
                  Render video
                </ConfirmButton>
              ) : null}
              {canEdit ? (
                <ActionForm action={requestDraftAction} successMessage="A new draft is being written." className="flex flex-col gap-2">
                  <input type="hidden" name="campaignId" value={campaign.id} />
                  <input type="hidden" name="creativeId" value={creative.id} />
                  <div>
                    <SubmitButton variant="secondary" pendingLabel="Queuing…">
                      Draft again
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
              {isOwner && current.status !== 'superseded' && current.status !== 'rejected' ? (
                <ConfirmButton
                  action={rejectScriptAction.bind(null, campaign.id, current.id)}
                  title={`Reject revision ${current.revisionNo}?`}
                  body="It can no longer be approved or rendered. Draft again or edit it to continue."
                  confirmLabel="Reject"
                  confirmVariant="danger"
                  variant="quiet"
                >
                  Reject
                </ConfirmButton>
              ) : null}
            </div>
          </Card>

          <Card title="Storyboard">
            <Storyboard revision={current} canListen={canEdit} />
          </Card>

          <Card title="Caption copy">
            <p className="whitespace-pre-wrap text-sm">{current.captionCopy || '—'}</p>
          </Card>

          {previous ? (
            <Card title={`Changes since revision ${previous.revisionNo}`}>
              <Diff before={previous} after={current} />
            </Card>
          ) : null}

          {canEdit && current.status !== 'superseded' && current.status !== 'rejected' ? (
            <Card title="Edit as a new revision">
              <details>
                <summary className="min-h-11 cursor-pointer py-2 text-sm text-violet">Open the editor</summary>
                {speaks ? (
                  <p className="mt-2 text-sm text-slate">
                    Lines are spoken in the presenter&rsquo;s voice. A changed line is spoken again when you save (a fraction of a cent, quoted and reserved first); an unchanged one keeps its audio.
                  </p>
                ) : null}
                <ActionForm action={editScriptAction} successMessage="Saved as a new revision. It needs a fresh approval." className="mt-3 flex flex-col gap-4">
                  <input type="hidden" name="campaignId" value={campaign.id} />
                  <input type="hidden" name="revisionId" value={current.id} />
                  {current.storyboard.map((scene, i) => (
                    <fieldset key={scene.id} className="flex flex-col gap-3 rounded border border-line p-3">
                      <legend className="num px-1 text-xs text-slate">
                        Scene {i + 1} · {fmt(scene.startMs)}–{fmt(scene.endMs)} s
                      </legend>
                      <TextArea name={`onScreen_${i}`} label="On screen" defaultValue={scene.onScreen} rows={2} maxLength={600} />
                      <TextArea name={`line_${i}`} label="Spoken line or caption" defaultValue={scene.line} rows={2} maxLength={400} />
                    </fieldset>
                  ))}
                  <TextArea name="captionCopy" label="Caption copy" defaultValue={current.captionCopy} rows={4} maxLength={2200} />
                  <TextField name="ctaText" label="Call to action" defaultValue={current.ctaText} maxLength={80} />
                  <TextField name="disclosureText" label="Disclosure label" defaultValue={current.disclosureText} maxLength={120} hint="Shown on every frame. It must say it is an ad and that the presenter is AI." />
                  <TextField name="changeNote" label="What changed" optional maxLength={500} />
                  <div>
                    <SubmitButton pendingLabel="Saving…">Save new revision</SubmitButton>
                  </div>
                </ActionForm>
              </details>
            </Card>
          ) : null}

          {revisions.length > 1 ? (
            <Card title="Earlier revisions">
              <ul className="divide-y divide-line">
                {revisions.slice(1).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span className="num">r{r.revisionNo}</span>
                    <StatusChip status={r.status} />
                    <span className="text-slate">{r.changeNote ?? (r.origin === 'ai' ? 'Drafted by the studio' : '')}</span>
                    <Timestamp at={r.createdAt} timeZone={tz} className="ml-auto text-xs text-slate" />
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}
