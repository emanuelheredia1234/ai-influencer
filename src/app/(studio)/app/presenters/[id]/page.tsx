import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { AutoRefresh } from '@/app/(studio)/app/_lib/auto-refresh';
import { isAppError } from '@/lib/errors';
import { getBudgetSummary } from '@/server/core';
import {
  characterRevisionLabel,
  FICTIONAL_BADGE,
  getPresenter,
  getRealisticLook,
  listLookVoices,
  listUnknownGenerations,
  lookDraftOf,
  lookOf,
  MIN_TRAINING_IMAGES,
  quoteLookSteps,
  type LookStepKey,
  type LookStepQuote,
  type RealisticLookView,
} from '@/server/creative';
import type { VoiceOption } from '@/server/providers/presenter-video';
import { Callout, Card, Chip, ConfirmButton, KeyValueRows, PageHeader, StatusChip, Timestamp } from '@/ui';
import { PROVIDER_LABEL, inFlight } from '../_parts/labels';
import { draftRevisionAction } from './actions';
import { GenerationHistory, UnknownGenerations } from './generations';
import { LookReview } from './look-review';
import { LookWizard } from './look-wizard';

export const metadata: Metadata = { title: 'Presenter' };

/** The paid steps the wizard shows a button for right now (each needs its quote). */
function stepsToQuote(look: RealisticLookView): LookStepKey[] {
  const draft = look.draft;
  if (!draft) return [];
  const steps: LookStepKey[] = ['candidates'];
  if (draft.front) {
    steps.push('side', 'close_up', 'medium', 'medium_wide');
    if (Number.isFinite(MIN_TRAINING_IMAGES[draft.provider])) steps.push('portrait_set', 'training');
  }
  if (draft.voice.kind === 'preset') steps.push('voice_sample');
  return steps;
}

/** One presenter: its character revisions and the realistic look of the draft (REQUIREMENTS P1–P5). */
export default async function PresenterPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getPageCtx();
  const { id } = await params;
  const query = await searchParams;
  const presenter = await getPresenter(ctx, id);
  if (!presenter) notFound();
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const timeZone = ctx.workspace.settings.timezone;
  const currency = ctx.workspace.settings.currency;
  const latest = presenter.latest;
  const working = latest && latest.status === 'draft' ? latest : null;
  const shown = working ?? presenter.current ?? latest;
  const look = shown ? await getRealisticLook(ctx, shown.id) : null;
  const restart = query.restart === '1' && Boolean(working) && isOwner;
  const describing = Boolean(working && look && isOwner && presenter.isFictional && (restart || (!look.draft && !look.look)));
  const busy = look ? look.generations.some(inFlight) : false;

  let voices: VoiceOption[] | null = null;
  let voicesProblem: string | null = null;
  if (describing && look) {
    const speaker = look.options.voice === 'none' ? null : look.options.voice;
    try {
      voices = speaker ? await listLookVoices(ctx, speaker) : [];
    } catch (error) {
      if (!isAppError(error)) throw error;
      voices = [];
      voicesProblem = error.message;
    }
  }
  let quotes: Partial<Record<LookStepKey, LookStepQuote>> = {};
  if (working && look?.draft && isOwner && !busy && !describing && presenter.isFictional) {
    quotes = await quoteLookSteps(ctx, working.id, { steps: stepsToQuote(look), signal: AbortSignal.timeout(20_000) });
  }
  // Every paid step is reserved from this month's budget: say so before the owner meets a refusal.
  const noBudget = Boolean(working && isOwner && presenter.isFictional && !(await getBudgetSummary(ctx)));
  const unknown = (await listUnknownGenerations(ctx)).filter((g) => g.presenterId === presenter.id);
  const focus = typeof query.generation === 'string' ? query.generation : null;
  const approvedLook = presenter.current ? lookOf(presenter.current) : null;

  return (
    <>
      <PageHeader
        back={{ href: '/app/presenters', label: 'Presenters' }}
        eyebrow={`${presenter.code} · ${presenter.tagline || presenter.archetype}`}
        title={presenter.name}
        chip={<StatusChip status={presenter.status} />}
        description="Character revisions and the realistic look. Every video says on screen that the presenter is AI."
      />
      <div className="space-y-4">
        <AutoRefresh active={busy && !describing} label="Updating as each step finishes…" />
        <Card title="Character">
          <KeyValueRows
            rows={[
              { label: 'Presenter', value: presenter.isFictional ? <Chip tone="neutral">{FICTIONAL_BADGE}</Chip> : <Chip tone="review">Licensed likeness</Chip> },
              { label: 'Approved revision', value: presenter.current ? characterRevisionLabel(presenter.name, presenter.current.revisionNo) : 'None yet' },
              {
                label: 'Latest revision',
                value: latest ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    {characterRevisionLabel(presenter.name, latest.revisionNo)} <StatusChip status={latest.status} />
                  </span>
                ) : null,
              },
              {
                label: 'In the videos',
                value: approvedLook
                  ? approvedLook.provider === 'simulator'
                    ? 'A simulated realistic person (made without a key): the same face in every video, labeled as AI, never published.'
                    : `A realistic fictional person made with ${PROVIDER_LABEL[approvedLook.provider]}: the same face in every video, labeled as AI.`
                  : 'Drawn by the studio: captions and a name plate over the page, no face.',
              },
            ]}
          />
          <p className="mt-3 text-sm text-slate">
            <Link href={`/app/presenters?presenter=${presenter.id}`} className="text-violet underline underline-offset-2">
              {canEdit ? 'Edit the profile' : 'Show the profile'}
            </Link>{' '}
            (voice and style, source material, continuity check).
          </p>
        </Card>

        <UnknownGenerations presenterId={presenter.id} generations={unknown} focus={focus} isOwner={isOwner} currency={currency} timeZone={timeZone} />

        {!presenter.isFictional ? (
          <Callout tone="held" title="No realistic look for a real person">
            A real person&rsquo;s likeness is not offered for generated video. Realistic presenters are invented, fictional characters; this presenter stays on the licensed likeness path.
          </Callout>
        ) : working && look ? (
          <section aria-labelledby="look-title" className="space-y-4">
            <div>
              <h2 id="look-title" className="text-lg font-semibold leading-6 text-ink">
                Realistic look for {characterRevisionLabel(presenter.name, working.revisionNo)}
              </h2>
              <p className="mt-1 text-[0.9375rem] leading-6 text-slate">
                A realistic, fictional AI person with the same face, look and voice in every video, made with the workspace&rsquo;s own API key. Presenter shots open and close a video;
                the product itself stays on the page scenes. Without a look the studio draws the presenter as a name card.
              </p>
            </div>
            {noBudget ? (
              <Callout tone="warning" title="No budget for this month yet">
                Every paid step of the look is reserved from this month&rsquo;s budget before it is sent, so none can start until an owner approves one on{' '}
                <Link href="/app/budget" className="text-violet underline underline-offset-2">
                  Budget
                </Link>
                .
              </Callout>
            ) : null}
            <LookWizard
              presenterId={presenter.id}
              look={look}
              quotes={quotes}
              voices={voices}
              voicesProblem={voicesProblem}
              restart={restart}
              isOwner={isOwner}
              canOpen={canEdit}
              currency={currency}
              focusStep={typeof query.focus === 'string' ? query.focus : null}
            />
          </section>
        ) : (
          <Card title="Realistic look" actions={look?.look ? <Chip tone="done">Approved</Chip> : null}>
            <div className="space-y-4">
              {look?.look ? (
                <LookReview look={look} canOpen={canEdit} />
              ) : (
                <p className="text-[0.9375rem] leading-6 text-slate">
                  This character has no realistic look: the studio draws it as a name card with captions over the page. A realistic look is a fictional AI person made with the
                  workspace&rsquo;s own Higgsfield or xAI key (or the simulator), with the same face in every video.
                </p>
              )}
              {canEdit ? (
                <ConfirmButton
                  action={draftRevisionAction.bind(null, presenter.id)}
                  title={`Draft ${characterRevisionLabel(presenter.name, (latest?.revisionNo ?? 0) + 1)}?`}
                  body="A new draft revision carries the current profile and look. The owner then makes or changes the look and approves the revision; the approved revision stays in use until then."
                  confirmLabel="Draft the revision"
                  variant={look?.look ? 'secondary' : 'primary'}
                >
                  {look?.look ? 'Draft a revision to change the look' : 'Draft a revision for a realistic look'}
                </ConfirmButton>
              ) : null}
            </div>
          </Card>
        )}

        {look && look.generations.length > 0 ? <GenerationHistory generations={look.generations} currency={currency} timeZone={timeZone} /> : null}

        <Card title="Revisions">
          <ul className="divide-y divide-line">
            {presenter.versions.map((v) => {
              const finished = lookOf(v);
              const started = lookDraftOf(v);
              return (
                <li key={v.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm">
                  <span className="font-medium text-ink">{characterRevisionLabel(presenter.name, v.revisionNo)}</span>
                  <StatusChip status={v.status} />
                  <span className="text-slate">
                    {finished ? `Realistic look, ${PROVIDER_LABEL[finished.provider]}` : started ? `Look in progress, ${PROVIDER_LABEL[started.provider]}` : 'Name card'}
                  </span>
                  <Timestamp at={v.createdAt} timeZone={timeZone} mode="date" className="ml-auto text-xs text-slate" />
                </li>
              );
            })}
          </ul>
        </Card>
      </div>
    </>
  );
}
