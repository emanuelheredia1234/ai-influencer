/**
 * The generated presenter shots of one render attempt (presenter-video design §6.3, §8): each
 * clip's status, its cost and how that cost is known, its stills, and the owner's choices when a
 * shot was not made ("Try this shot again" or "Use the name card instead").
 */
import Link from 'next/link';
import { formatMoney } from '@/lib/money';
import { resolvePresenterVideoSettings, type Ctx } from '@/server/core';
import type { PresenterRenderPreview, RenderPresenterClip, ScriptRevision } from '@/server/creative';
import { Callout, Card, Chip, ConfirmButton, Money } from '@/ui';
import { COST_BASIS, GENERATION_STATUS, directionText, inFlight } from '../../presenters/_parts/labels';
import { Still } from '../../presenters/_parts/media';
import { nameCardInsteadAction, requestRenderAction } from '../actions';

const STOPPED = new Set(['failed', 'moderated', 'expired', 'unknown', 'cancelled']);

function ClipCost({ clip, currency }: { clip: RenderPresenterClip; currency: string }) {
  const g = clip.generation;
  if (clip.reused) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span className="num">{formatMoney(0, currency)}</span>
        <Chip tone="neutral" title={COST_BASIS.reused!.meaning}>
          {COST_BASIS.reused!.label}
        </Chip>
      </span>
    );
  }
  if (!g) return <Money minor={null} currency={currency} />;
  if (g.actualMinor !== null && g.costBasis) {
    const basis = COST_BASIS[g.costBasis]!;
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span className="num">{formatMoney(g.actualMinor, currency)}</span>
        <Chip tone={g.costBasis === 'billed' ? 'done' : g.costBasis === 'unbilled_estimate' ? 'review' : 'neutral'} title={basis.meaning}>
          {basis.label}
        </Chip>
      </span>
    );
  }
  if (g.status === 'cancelled' || (g.status === 'failed' && g.actualMinor === 0)) return <span className="num">{formatMoney(0, currency)}</span>;
  return (
    <span className="text-slate">
      reserved up to <span className="num">{formatMoney(g.quotedMinor, currency)}</span>
    </span>
  );
}

export function PresenterClips({
  ctx,
  campaignId,
  attemptNo,
  renderStatus,
  revision,
  revisionApproved,
  retry = null,
  clips,
  canEdit,
}: {
  ctx: Ctx;
  campaignId: string;
  attemptNo: number | null;
  renderStatus: string;
  revision: ScriptRevision | null;
  /** The render's script revision is still approved, so it can be rendered again. */
  revisionApproved: boolean;
  /** What rendering the revision again would pay for its shots now (quoted, nothing reserved). */
  retry?: PresenterRenderPreview | null;
  clips: RenderPresenterClip[];
  canEdit: boolean;
}) {
  const currency = ctx.workspace.settings.currency;
  const limit = resolvePresenterVideoSettings(ctx.workspace.settings).maxAttemptsPerShot;
  const blocked = renderStatus === 'blocked';
  const stopped = clips.filter((c) => c.generation && STOPPED.has(c.generation.status));
  return (
    <Card
      title={`Presenter shots${attemptNo ? `, attempt ${attemptNo}` : ''}`}
      eyebrow="Generated clips, composed under the disclosure, name plate and captions"
    >
      <div className="space-y-4">
        {renderStatus === 'preparing' ? (
          <Callout tone="info" title="Making the presenter clips">
            The video is composed once every clip is in. Each clip was quoted and reserved before it was sent.
          </Callout>
        ) : null}
        {blocked && stopped.length > 0 ? (
          <Callout tone="held" title="A presenter shot was not made">
            The video was not composed and its composition reservation was released. Clips already made stay paid and are reused by the next attempt. Try the shot again (a new
            attempt, quoted and reserved first), or use the captions-only name card instead.
          </Callout>
        ) : null}
        <ul className="space-y-4">
          {clips.map((clip) => {
            const index = revision ? revision.storyboard.findIndex((s) => s.id === clip.sceneId) : -1;
            const scene = index >= 0 ? revision!.storyboard[index]! : null;
            const sceneLabel = index >= 0 ? `Scene ${index + 1}` : `Scene ${clip.sceneId}`;
            const g = clip.generation;
            const status = clip.reused && g?.status === 'succeeded' ? { label: 'Reused', tone: 'done' as const } : g ? GENERATION_STATUS[g.status] : { label: 'Missing', tone: 'held' as const };
            const shotStopped = Boolean(g && STOPPED.has(g.status));
            return (
              <li key={clip.sceneId} className="rounded-lg border border-line p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-semibold leading-6 text-ink">{sceneLabel}</p>
                    <p className="text-sm text-slate">{directionText(scene?.visual.presenter)}</p>
                    {scene?.line ? <p className="mt-1 text-sm font-medium text-ink">“{scene.line}”</p> : null}
                  </div>
                  <Chip tone={status.tone}>{status.label}</Chip>
                </div>
                <dl className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
                  <div className="flex flex-wrap gap-x-2">
                    <dt className="text-slate">Cost</dt>
                    <dd>
                      <ClipCost clip={clip} currency={currency} />
                    </dd>
                  </div>
                  {g ? (
                    <div className="flex flex-wrap gap-x-2">
                      <dt className="text-slate">Attempt</dt>
                      <dd className="num">
                        {g.attemptNo} of at most {limit}
                      </dd>
                    </div>
                  ) : null}
                </dl>
                {g?.status === 'succeeded' && g.stillAssetIds.length > 0 ? (
                  <ul className="mt-3 grid max-w-xs grid-cols-3 gap-1.5" aria-label={`Stills of ${sceneLabel.toLowerCase()}`}>
                    {g.stillAssetIds.map((assetId, i) => (
                      <li key={assetId}>
                        <Still assetId={assetId} alt={`${sceneLabel}, still at ${['10', '50', '90'][i] ?? '?'} %`} canOpen={canEdit} size="fill" caption={`${['10', '50', '90'][i] ?? '?'} %`} />
                      </li>
                    ))}
                  </ul>
                ) : null}
                {g && inFlight(g) ? <p className="mt-2 text-sm text-slate">Being made by the service. The page updates by itself.</p> : null}
                {shotStopped && g?.error ? <p className="mt-2 text-sm text-slate [overflow-wrap:anywhere]">{g.error}</p> : null}
                {g?.status === 'moderated' ? (
                  <p className="mt-1 text-sm text-slate">A moderated prompt is never rewritten automatically. Change the line, or use the name card.</p>
                ) : null}
                {canEdit && blocked && shotStopped && g?.status !== 'unknown' && retry?.problem ? <p className="mt-1 text-sm font-medium text-held">{retry.problem}</p> : null}
                {g?.status === 'unknown' ? (
                  <p className="mt-2 text-sm">
                    <Link href={`/app/presenters/${g.presenterId}?generation=${g.id}#unknown`} className="text-violet underline underline-offset-2">
                      Resolve it on the presenter&rsquo;s page
                    </Link>{' '}
                    <span className="text-slate">before the shot is tried again, so it is never paid for twice.</span>
                  </p>
                ) : null}
                {canEdit && blocked && shotStopped && g?.status !== 'unknown' && revision ? (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {revisionApproved ? (
                      <ConfirmButton
                        action={requestRenderAction.bind(null, campaignId, revision.id)}
                        title={`Try ${sceneLabel.toLowerCase()} again?`}
                        body={
                          <>
                            {retry && !retry.problem ? (
                              <p>
                                {retry.newClips.length} new {retry.newClips.length === 1 ? 'attempt' : 'attempts'}, reserved before {retry.newClips.length === 1 ? 'it is' : 'they are'} sent: up
                                to <strong className="num text-ink">{formatMoney(retry.newClipsMinor, currency)}</strong>
                                {retry.simulated ? ' (simulated: nothing is paid)' : ''}. {retry.reused} finished {retry.reused === 1 ? 'shot is' : 'shots are'} reused at no cost.
                              </p>
                            ) : (
                              <p>
                                A new attempt for this shot is quoted and reserved before it is sent (the last attempt was quoted at up to{' '}
                                <strong className="num text-ink">{formatMoney(g!.quotedMinor, currency)}</strong>). Finished shots are reused at no cost.
                              </p>
                            )}
                            {retry?.problem ? <p className="mt-2 text-sm font-medium leading-5 text-held">{retry.problem}</p> : null}
                            <p className="mt-2 text-sm leading-5">At most {limit} paid attempts per shot. If the budget cannot cover it, the render waits on hold.</p>
                          </>
                        }
                        confirmLabel="Reserve and try again"
                        variant="primary"
                        size="sm"
                        disabled={Boolean(retry?.problem)}
                      >
                        Try this shot again
                      </ConfirmButton>
                    ) : null}
                    <ConfirmButton
                      action={nameCardInsteadAction.bind(null, campaignId, revision.id, clip.sceneId)}
                      title={`Use the name card for ${sceneLabel.toLowerCase()}?`}
                      body="A new script revision shows the captions-only name card in this scene instead of a generated shot (same line, same timing). It needs the owner's approval, then a new render; nothing is generated for this scene."
                      confirmLabel="Use the name card"
                      variant="secondary"
                      size="sm"
                    >
                      Use the name card instead
                    </ConfirmButton>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
}
