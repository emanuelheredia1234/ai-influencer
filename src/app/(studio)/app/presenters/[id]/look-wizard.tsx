/**
 * The "Realistic look" wizard of a draft character revision (owner only for every step that
 * changes it). Server-rendered: the jobs run in the background and the page refreshes itself
 * while a step is being made. Every paid step goes through a confirmation that shows its quote.
 */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { formatMoney } from '@/lib/money';
import type { ActionResult } from '@/server/core';
import {
  LIKENESS_ATTESTATION,
  MIN_TRAINING_IMAGES,
  VOICE_ATTESTATION,
  VOICE_SAMPLE_TEXT,
  type LookStepKey,
  type LookStepQuote,
  type LookView,
  type PresenterGeneration,
  type RealisticLookView,
} from '@/server/creative';
import type { VoiceOption } from '@/server/providers/presenter-video';
import { ActionForm, Callout, Card, Checkbox, Chip, ConfirmButton, KeyValueRows, Select, SubmitButton, TextArea, TextField, cx } from '@/ui';
import { FRAMING_LABEL, GENERATION_STATUS, inFlight } from '../_parts/labels';
import { AudioPlayer, QuoteBody, Still, quoteShort } from '../_parts/media';
import {
  approveLookAction,
  finalizeLookAction,
  pickFrontAction,
  requestCandidatesAction,
  requestPortraitSetAction,
  requestViewsAction,
  requestVoiceSampleAction,
  startLookAction,
} from './actions';
import { LookReview } from './look-review';
import { StepTitle } from './step-title';
import { TrainingForm } from './training-form';

const VIEW_LABEL: Record<LookView, string> = {
  side: 'Side view',
  close_up: `${FRAMING_LABEL.close_up} keyframe`,
  medium: `${FRAMING_LABEL.medium} keyframe`,
  medium_wide: `${FRAMING_LABEL.medium_wide} keyframe`,
};
const NEEDED_VIEWS: readonly LookView[] = ['side', 'close_up', 'medium'];

export interface WizardProps {
  presenterId: string;
  look: RealisticLookView;
  quotes: Partial<Record<LookStepKey, LookStepQuote>>;
  /** The voices for the describe form, or null when the form is not shown. */
  voices: VoiceOption[] | null;
  voicesProblem: string | null;
  /** Show the describe form even though a look was started ("Start again"). */
  restart: boolean;
  isOwner: boolean;
  canOpen: boolean;
  currency: string;
  /** The step the owner's last action led to (`?focus=` in the address): its title takes focus. */
  focusStep?: string | null;
}

/** What a paid step's button says while another step of the look is being made. */
const WAIT_FOR_STEP = 'A step of this look is being made. This is available again when it is done; the page updates by itself.';

/**
 * A numbered step of the wizard. Steps not reached yet are dimmed and say so. Its title takes
 * focus when the owner's last action led here, or when the step changes phase after the control
 * that had focus went away (`phase`).
 */
function Step({ n, title, state, children, id, phase, focus }: { n: number; title: string; state: 'done' | 'current' | 'todo'; children: ReactNode; id?: string; phase?: string; focus?: boolean }) {
  return (
    <Card
      id={id}
      tone={state === 'todo' ? 'mist' : 'plain'}
      eyebrow={`Step ${n} of 5`}
      title={
        <StepTitle phase={phase ?? state} focusOnMount={focus}>
          {title}
        </StepTitle>
      }
      actions={state === 'done' ? <Chip tone="done">Done</Chip> : state === 'todo' ? <Chip tone="neutral">Not yet</Chip> : null}
    >
      {children}
    </Card>
  );
}

function Progress({ generations }: { generations: PresenterGeneration[] }) {
  if (generations.length === 0) return null;
  return (
    <ul className="space-y-1" aria-label="Steps being made">
      {generations.map((g) => (
        <li key={g.id} className="flex flex-wrap items-center gap-2 text-sm text-slate">
          <Chip tone={GENERATION_STATUS[g.status].tone}>{GENERATION_STATUS[g.status].label}</Chip>
          <span>Attempt {g.attemptNo}. The page updates by itself.</span>
        </li>
      ))}
    </ul>
  );
}

/** A paid step's button: the confirmation names what it reserves before anything is sent. */
function PaidStep({
  label,
  title,
  what,
  quote,
  confirmLabel,
  action,
  variant = 'primary',
  busy = false,
}: {
  label: string;
  title: string;
  what: string;
  quote: LookStepQuote | undefined;
  confirmLabel: string;
  action: () => Promise<ActionResult<unknown>>;
  variant?: 'primary' | 'secondary';
  /** Another step is being made: the button stays (and keeps focus) but cannot start this one. */
  busy?: boolean;
}) {
  return (
    <div className="flex flex-col items-start gap-1">
      <ConfirmButton
        action={action}
        title={title}
        body={<QuoteBody quote={quote?.quote} problem={quote?.problem ?? null} what={what} />}
        confirmLabel={confirmLabel}
        confirmVariant="primary"
        variant={variant}
        disabled={!quote?.quote && !busy}
        unavailable={busy ? WAIT_FOR_STEP : undefined}
      >
        {label}
      </ConfirmButton>
      <span className="text-xs text-slate" aria-live="polite">
        {busy ? 'Waiting for the step being made.' : quote?.quote ? `Reserves ${quoteShort(quote.quote)} first.` : quote?.problem ? `No quote: ${quote.problem}` : 'Quoted when it is available.'}
      </span>
    </div>
  );
}

function DescribeForm({ presenterId, look, voices, voicesProblem }: { presenterId: string; look: RealisticLookView; voices: VoiceOption[]; voicesProblem: string | null }) {
  const { options, draft, version } = look;
  const current = draft?.voice.kind === 'preset' ? draft.voice.voiceId : 'none';
  const voiceHint =
    options.voice === 'simulator'
      ? 'Simulated voices: a soft tick per word, not a real voice. No real person’s voice is cloned.'
      : options.voice === 'xai'
        ? 'xAI preset voices, the same in every clip and every spoken line. No real person’s voice is cloned.'
        : 'No xAI key: the presenter cannot speak. Higgsfield presenter shots are silent and the captions carry the words. Add an xAI key on Settings → Connections for speech.';
  return (
    <ActionForm action={startLookAction} aria-label="Describe the realistic look" className="flex flex-col gap-5">
      <input type="hidden" name="presenterId" value={presenterId} />
      <input type="hidden" name="versionId" value={version.id} />
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold text-ink">Make the look with</legend>
        {options.options.map((o) => (
          <label
            key={o.id}
            className={cx(
              'flex min-h-11 gap-3 rounded-lg border border-line p-3',
              o.available ? 'cursor-pointer has-checked:border-violet has-checked:bg-wash' : 'cursor-not-allowed bg-mist text-slate',
            )}
          >
            <input
              type="radio"
              name="provider"
              value={o.id}
              defaultChecked={o.available && o.id === (draft?.provider && options.choices.includes(draft.provider) ? draft.provider : options.defaultProvider)}
              disabled={!o.available}
              required
              className="mt-1 size-5 flex-none accent-violet"
            />
            <span className="min-w-0">
              <span className="block font-semibold leading-6 text-ink">
                {o.label}
                {o.simulated ? <span className="ml-2 align-middle"><Chip tone="neutral">Simulated</Chip></span> : null}
              </span>
              <span className="block text-sm leading-5 text-slate">{o.note}</span>
            </span>
          </label>
        ))}
        <p className="text-sm text-slate">The look stays with the service that made it: every clip of this character is made there, never elsewhere.</p>
      </fieldset>
      <TextArea
        name="appearance"
        label="Appearance"
        defaultValue={version.appearance}
        rows={3}
        maxLength={600}
        required
        hint="An invented adult: say so, for example “adult woman in her thirties”. No real person, no lookalike, no celebrity, no one under 18."
      />
      <TextField
        name="styleLine"
        label="Wardrobe, set and light"
        defaultValue={draft?.styleLine ?? ''}
        maxLength={300}
        required
        hint="The same in every shot, for example “green sweater, bright daylight desk, soft window light”."
      />
      <Select
        name="voiceId"
        label="Voice"
        defaultValue={voices.some((v) => v.voiceId === current) ? current : 'none'}
        options={[{ value: 'none', label: 'No voice: captions only' }, ...voices.map((v) => ({ value: v.voiceId, label: v.description ? `${v.name}: ${v.description}` : v.name }))]}
        hint={voicesProblem ? `${voiceHint} The voice list could not be read (${voicesProblem}).` : voiceHint}
      />
      <div>
        <SubmitButton pendingLabel="Checking the description…">Save and continue</SubmitButton>
      </div>
    </ActionForm>
  );
}

function DescribeSummary({ presenterId, look }: { presenterId: string; look: RealisticLookView }) {
  const draft = look.draft!;
  const option = look.options.options.find((o) => o.id === draft.provider);
  return (
    <>
      <KeyValueRows
        rows={[
          { label: 'Made with', value: option?.label ?? draft.provider },
          { label: 'Appearance', value: look.version.appearance },
          { label: 'Wardrobe, set and light', value: draft.styleLine },
          { label: 'Voice', value: draft.voice.kind === 'preset' ? `${draft.voice.voiceId} (preset)` : 'None: captions only' },
        ]}
      />
      <p className="mt-3 text-sm text-slate">
        <Link href={`/app/presenters/${presenterId}?restart=1#describe`} className="text-violet underline underline-offset-2">
          Start again
        </Link>{' '}
        to change the service, the description or the voice. The stills picked so far are dropped; the ones already made stay in the history.
      </p>
    </>
  );
}

function FacesStep({ presenterId, look, quotes, busy, isOwner, canOpen }: { presenterId: string; look: RealisticLookView; quotes: WizardProps['quotes']; busy: boolean; isOwner: boolean; canOpen: boolean }) {
  const draft = look.draft!;
  const making = look.generations.filter((g) => (g.purpose === 'candidates' || g.purpose === 'portrait_set') && inFlight(g));
  const faces = look.candidates;
  const pick = faces.length > 0 && isOwner ? (
    <ActionForm action={pickFrontAction} aria-label="Pick the face" className="flex flex-col gap-3">
      <input type="hidden" name="presenterId" value={presenterId} />
      <input type="hidden" name="versionId" value={look.version.id} />
      <fieldset>
        <legend className="mb-2 text-sm font-semibold text-ink">Candidate faces</legend>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {faces.map((c, i) => (
            <li key={c.assetId} className="min-w-0">
              <label className="flex cursor-pointer flex-col gap-1.5 rounded-lg border border-line p-1.5 has-checked:border-violet has-checked:bg-wash">
                <Still assetId={c.assetId} alt={`Candidate face ${i + 1}`} canOpen={canOpen} />
                <span className="flex min-h-11 items-center gap-2 px-1 text-sm font-medium text-ink">
                  <input type="radio" name="assetId" value={c.assetId} defaultChecked={draft.front?.assetId === c.assetId} required className="size-5 flex-none accent-violet" />
                  Candidate face {i + 1}
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div>
        <SubmitButton pendingLabel="Saving…">Use this face</SubmitButton>
      </div>
    </ActionForm>
  ) : null;
  return (
    <div className="space-y-4">
      <p className="text-[0.9375rem] leading-6 text-slate">
        The service makes four candidate faces from the description. Pick the one that becomes the presenter: every keyframe and every clip starts from it.
      </p>
      {draft.provider === 'higgsfield' ? (
        <p className="text-sm text-slate">Higgsfield makes the same faces again for the same description. For other faces, change the description with “Start again”.</p>
      ) : null}
      <Progress generations={making} />
      {draft.front ? (
        <div className="flex flex-wrap items-start gap-4">
          <Still assetId={draft.front.assetId} alt="The chosen face (front view)" canOpen={canOpen} caption="The chosen face" />
          {pick ? (
            <details className="min-w-0 flex-1">
              <summary className="min-h-11 cursor-pointer py-2 text-sm text-violet">Pick another face</summary>
              <div className="mt-2">{pick}</div>
            </details>
          ) : null}
        </div>
      ) : (
        pick
      )}
      {isOwner ? (
        <PaidStep
          label={faces.length ? 'Make 4 more faces' : 'Make 4 candidate faces'}
          title="Make four candidate faces?"
          what={`Four portraits from the description, made with ${look.options.options.find((o) => o.id === draft.provider)?.label ?? draft.provider}`}
          quote={quotes.candidates}
          confirmLabel="Reserve and make"
          variant={faces.length ? 'secondary' : 'primary'}
          busy={busy}
          action={requestCandidatesAction.bind(null, presenterId, look.version.id)}
        />
      ) : null}
    </div>
  );
}

function ViewsStep({ presenterId, look, quotes, busy, isOwner, canOpen, currency }: { presenterId: string; look: RealisticLookView; quotes: WizardProps['quotes']; busy: boolean; isOwner: boolean; canOpen: boolean; currency: string }) {
  const draft = look.draft!;
  const making = look.generations.filter((g) => (g.purpose === 'side' || g.purpose === 'keyframe' || g.purpose === 'training') && inFlight(g));
  const missing = NEEDED_VIEWS.filter((v) => !look.views[v]);
  const missingQuotes = missing.map((v) => quotes[v]);
  const allQuoted = missingQuotes.every((q) => q?.quote);
  const sum = missingQuotes.reduce((total, q) => total + (q?.quote?.estimateMaxMinor ?? 0), 0);
  const trains = Number.isFinite(MIN_TRAINING_IMAGES[draft.provider]);
  const providerLabel = look.options.options.find((o) => o.id === draft.provider)?.label ?? draft.provider;
  const tiles: LookView[] = ['side', 'close_up', 'medium', 'medium_wide'];
  return (
    <div className="space-y-4">
      <p className="text-[0.9375rem] leading-6 text-slate">
        A side view and one keyframe per framing, each 9:16. A keyframe is the approved first frame of every clip in that framing, so the same face opens every shot.
      </p>
      <Progress generations={making} />
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {tiles.map((view) => {
          const made = look.views[view];
          const pending = look.generations.find((g) => inFlight(g) && (g.opSpec as { view?: unknown }).view === view);
          return (
            <li key={view} className="flex min-w-0 flex-col gap-2">
              {made ? (
                <Still assetId={made.assetId} alt={VIEW_LABEL[view]} canOpen={canOpen} caption={VIEW_LABEL[view]} />
              ) : (
                <div className="flex aspect-[9/16] w-full max-w-[180px] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-line bg-mist p-2 text-center text-xs text-slate">
                  <span className="font-semibold text-ink">{VIEW_LABEL[view]}</span>
                  {pending ? GENERATION_STATUS[pending.status].label : view === 'medium_wide' ? 'Optional' : 'Not made yet'}
                </div>
              )}
              {isOwner && made ? (
                <PaidStep
                  label="Make again"
                  title={`Make the ${VIEW_LABEL[view].toLowerCase()} again?`}
                  what={`A new ${VIEW_LABEL[view].toLowerCase()} of the chosen face. The newest one is kept unless you choose another below`}
                  quote={quotes[view]}
                  confirmLabel="Reserve and make"
                  variant="secondary"
                  busy={busy}
                  action={requestViewsAction.bind(null, presenterId, look.version.id, [view], true)}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {isOwner ? (
        <div className="flex flex-wrap gap-4">
          {missing.length > 0 ? (
            <div className="flex flex-col items-start gap-1">
              <ConfirmButton
                unavailable={busy ? WAIT_FOR_STEP : undefined}
                action={requestViewsAction.bind(null, presenterId, look.version.id, [...missing], false)}
                title={`Make the ${missing.map((v) => VIEW_LABEL[v].toLowerCase()).join(', ')}?`}
                body={
                  allQuoted ? (
                    <>
                      <p>
                        {missing.length} {missing.length === 1 ? 'still' : 'stills'} of the chosen face, made with {providerLabel}. Up to{' '}
                        <strong className="num text-ink">{formatMoney(sum, currency)}</strong> is reserved from this month&rsquo;s budget before anything is sent, one reservation per still.
                      </p>
                      <p className="mt-2 text-sm leading-5">Each still: {missingQuotes[0]?.quote?.basis}</p>
                    </>
                  ) : (
                    <QuoteBody quote={null} problem={missingQuotes.find((q) => q?.problem)?.problem ?? null} what="These stills" />
                  )
                }
                confirmLabel="Reserve and make"
                variant="primary"
                disabled={!allQuoted && !busy}
              >
                {missing.length === NEEDED_VIEWS.length ? 'Make the side view and keyframes' : 'Make the missing stills'}
              </ConfirmButton>
              <span className="text-xs text-slate" aria-live="polite">
                {busy ? 'Waiting for the step being made.' : allQuoted ? `Reserves up to ${formatMoney(sum, currency)} first.` : 'No quote yet.'}
              </span>
            </div>
          ) : null}
          {!look.views.medium_wide ? (
            <PaidStep
              label="Add a medium-wide keyframe"
              title="Make a medium-wide keyframe?"
              what="An optional keyframe from the knees up"
              quote={quotes.medium_wide}
              confirmLabel="Reserve and make"
              variant="secondary"
              busy={busy}
              action={requestViewsAction.bind(null, presenterId, look.version.id, ['medium_wide'], false)}
            />
          ) : null}
        </div>
      ) : null}
      {trains && isOwner ? <TrainingPart presenterId={presenterId} look={look} quotes={quotes} busy={busy} canOpen={canOpen} providerLabel={providerLabel} /> : null}
    </div>
  );
}

/** Higgsfield (and the simulator): an optional trained identity (Soul ID) for the keyframes. */
function TrainingPart({ presenterId, look, quotes, busy, canOpen, providerLabel }: { presenterId: string; look: RealisticLookView; quotes: WizardProps['quotes']; busy: boolean; canOpen: boolean; providerLabel: string }) {
  const draft = look.draft!;
  const min = MIN_TRAINING_IMAGES[draft.provider];
  return (
    <details className="rounded-lg border border-line p-3">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold text-ink">Optional: train the identity (Soul ID)</summary>
      <div className="mt-2 space-y-3 text-[0.9375rem] leading-6 text-slate">
        {draft.soul ? (
          <Callout tone="success" title="Trained identity ready">
            Keyframes made from now on use it. Make the keyframes again to use it in this look.
          </Callout>
        ) : null}
        <p>
          {providerLabel} can learn the face from at least {min} portraits that clearly show the same person, then make the keyframes from what it learned. Make portrait sets of the chosen
          face, keep the ones that match, then train.
        </p>
        <PaidStep
          label="Make 4 portraits of this face"
          title="Make four portraits of the chosen face?"
          what="Four portraits of the chosen face, for training"
          quote={quotes.portrait_set}
          confirmLabel="Reserve and make"
          variant="secondary"
          busy={busy}
          action={requestPortraitSetAction.bind(null, presenterId, look.version.id)}
        />
        {!busy && look.candidates.length > 0 ? (
          <TrainingForm
            presenterId={presenterId}
            versionId={look.version.id}
            choices={look.candidates.map((c, i) => ({ assetId: c.assetId, label: `Portrait ${i + 1}` }))}
            min={min}
            canOpen={canOpen}
            canQuote={Boolean(quotes.training?.quote)}
            quote={<QuoteBody quote={quotes.training?.quote} problem={quotes.training?.problem ?? null} what={`One trained identity (Soul ID) on the kept portraits, made with ${providerLabel}`} />}
          />
        ) : null}
      </div>
    </details>
  );
}

function VoiceStep({ presenterId, look, quotes, busy, isOwner, canOpen }: { presenterId: string; look: RealisticLookView; quotes: WizardProps['quotes']; busy: boolean; isOwner: boolean; canOpen: boolean }) {
  const draft = look.draft!;
  if (draft.voice.kind !== 'preset') {
    return (
      <p className="text-[0.9375rem] leading-6 text-slate">
        No voice: presenter shots are silent and the captions carry every word.
        {draft.provider === 'higgsfield' && look.options.voice !== 'xai' ? ' Higgsfield needs an xAI key to speak; add one on Settings → Connections and start again to give the presenter a voice.' : ''}
      </p>
    );
  }
  const sample = draft.voiceSample;
  return (
    <div className="space-y-3">
      <p className="text-[0.9375rem] leading-6 text-slate">
        Preset voice <span className="font-semibold text-ink">{draft.voice.voiceId}</span>
        {draft.voice.provider === 'simulator' ? ' (simulated: a soft tick per word, not a real voice)' : ', from xAI'}. The same voice speaks every clip and every line. The sample says: “{VOICE_SAMPLE_TEXT}”
      </p>
      {sample ? <AudioPlayer assetId={sample.assetId} label="Voice sample" canOpen={canOpen} /> : <p className="text-sm text-slate">Optional: listen before you approve.</p>}
      {isOwner ? (
        <PaidStep
          label={sample ? 'Make the sample again' : 'Make a voice sample'}
          title="Speak the voice sample?"
          what="One neutral sentence in the chosen voice, spoken now"
          quote={quotes.voice_sample}
          confirmLabel="Reserve and speak"
          variant="secondary"
          busy={busy}
          action={requestVoiceSampleAction.bind(null, presenterId, look.version.id)}
        />
      ) : null}
    </div>
  );
}

/** Every finished attempt of each view of the current face, newest first. */
function attemptsOf(look: RealisticLookView): Partial<Record<LookView, { assetId: string; attemptNo: number }[]>> {
  const front = look.draft?.front?.sha256;
  const out: Partial<Record<LookView, { assetId: string; attemptNo: number }[]>> = {};
  for (const g of look.generations) {
    const spec = g.opSpec as { view?: unknown; sources?: { sha256?: unknown }[] };
    if (g.status !== 'succeeded' || typeof spec.view !== 'string' || spec.sources?.[0]?.sha256 !== front || !g.outputAssetIds[0]) continue;
    const view = spec.view as LookView;
    (out[view] ??= []).push({ assetId: g.outputAssetIds[0], attemptNo: g.attemptNo });
  }
  return out;
}

function FinalizeForm({ presenterId, look, canOpen, again }: { presenterId: string; look: RealisticLookView; canOpen: boolean; again: boolean }) {
  const attempts = attemptsOf(look);
  const views = (['side', 'close_up', 'medium', 'medium_wide'] as const).filter((v) => attempts[v]?.length);
  return (
    <ActionForm action={finalizeLookAction} aria-label="Keep these stills" className="flex flex-col gap-4">
      <input type="hidden" name="presenterId" value={presenterId} />
      <input type="hidden" name="versionId" value={look.version.id} />
      <p className="text-[0.9375rem] leading-6 text-slate">
        {again ? 'Newer stills were made after the look was kept. ' : ''}Keep the stills every clip will start from. Where a view was made more than once, choose the one to keep.
      </p>
      {views.map((view) => {
        const list = attempts[view]!;
        if (list.length === 1) return <input key={view} type="hidden" name={view} value={list[0]!.assetId} />;
        return (
          <fieldset key={view}>
            <legend className="mb-2 text-sm font-semibold text-ink">{VIEW_LABEL[view]}</legend>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {list.map((a, i) => (
                <li key={a.assetId} className="min-w-0">
                  <label className="flex cursor-pointer flex-col gap-1.5 rounded-lg border border-line p-1.5 has-checked:border-violet has-checked:bg-wash">
                    <Still assetId={a.assetId} alt={`${VIEW_LABEL[view]}, attempt ${a.attemptNo}`} canOpen={canOpen} />
                    <span className="flex min-h-11 items-center gap-2 px-1 text-sm text-ink">
                      <input type="radio" name={view} value={a.assetId} defaultChecked={i === 0} className="size-5 flex-none accent-violet" />
                      Attempt {a.attemptNo}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
      <div>
        <SubmitButton pendingLabel="Keeping…">{again ? 'Use the newer stills' : 'Use these stills'}</SubmitButton>
      </div>
    </ActionForm>
  );
}

function ApproveForm({ presenterId, look }: { presenterId: string; look: RealisticLookView }) {
  const final = look.look!;
  return (
    <ActionForm action={approveLookAction} aria-label="Approve the character" className="flex flex-col gap-3">
      <input type="hidden" name="presenterId" value={presenterId} />
      <input type="hidden" name="versionId" value={look.version.id} />
      <p className="text-[0.9375rem] leading-6 text-slate">
        Approving records your likeness attestation{final.voice.kind === 'preset' ? ' and the voice grant' : ''} with this revision, then approves it. Campaigns can then use this look; any later change
        to the face or the voice needs a fresh review.
      </p>
      <Checkbox name="attestLikeness" label={LIKENESS_ATTESTATION} required />
      {final.voice.kind === 'preset' ? <Checkbox name="attestVoice" label={VOICE_ATTESTATION} required /> : null}
      <TextField name="note" label="Note" optional maxLength={500} />
      <div>
        <SubmitButton icon="check" pendingLabel="Approving…">
          Approve character
        </SubmitButton>
      </div>
    </ActionForm>
  );
}

/** True when a newer still of a view was made after the look was kept. */
function newerThanKept(look: RealisticLookView): boolean {
  const final = look.look;
  if (!final) return false;
  const kept = new Set([...final.references.map((r) => r.assetId), ...Object.values(final.keyframes).map((k) => k!.assetId)]);
  return (['side', 'close_up', 'medium', 'medium_wide'] as const).some((v) => {
    const latest = look.views[v];
    return latest !== undefined && !kept.has(latest.assetId);
  });
}

/** The wizard for a draft revision. */
export function LookWizard({ presenterId, look, quotes, voices, voicesProblem, restart, isOwner, canOpen, currency, focusStep = null }: WizardProps) {
  const { draft, look: final } = look;
  const busy = look.generations.some(inFlight);
  const carried = Boolean(final) && look.generations.length === 0;
  const describing = isOwner && (restart || (!draft && !final));
  const pickedFront = Boolean(draft?.front);
  const viewsReady = Boolean(look.views.side && look.views.close_up && look.views.medium);
  const needsFinal = !final || newerThanKept(look);

  if (!isOwner && !draft && !final) {
    return <Callout tone="info" title="No realistic look yet">The owner makes the realistic look of a draft character revision.</Callout>;
  }

  return (
    <div className="space-y-4">
      {look.problems.length > 0 && isOwner && !describing ? (
        <Callout tone="info" title="What is left before approval">
          <ul className="list-disc space-y-0.5 pl-5">
            {look.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      ) : null}

      {carried && !describing ? (
        <Callout tone="info" title="This revision carries the approved look">
          The face, keyframes and voice are those of the revision it was drafted from. Approve it as it is, or start again for a new look.
        </Callout>
      ) : null}

      <Step n={1} id="describe" title="Describe the presenter" state={describing ? 'current' : draft || final ? 'done' : 'current'}>
        {describing && voices ? (
          <>
            {restart && (draft || final) ? (
              <Callout tone="warning" className="mb-4" title="Starting again replaces the look of this draft">
                The face, the keyframes and the voice sample picked so far are dropped, and the approval needs a fresh attestation. Stills already made stay in the history below.{' '}
                <Link href={`/app/presenters/${presenterId}`} className="text-violet underline underline-offset-2">
                  Keep the current look
                </Link>
                .
              </Callout>
            ) : null}
            <DescribeForm presenterId={presenterId} look={look} voices={voices} voicesProblem={voicesProblem} />
          </>
        ) : draft ? (
          isOwner ? <DescribeSummary presenterId={presenterId} look={look} /> : <p className="text-sm text-slate">Made with {look.options.options.find((o) => o.id === draft.provider)?.label}.</p>
        ) : (
          <p className="text-sm text-slate">The look of this revision was made on an earlier revision.</p>
        )}
      </Step>

      {!describing && draft && !carried ? (
        <>
          <Step n={2} id="faces" title="Pick the face" state={pickedFront ? 'done' : 'current'} focus={focusStep === 'faces'}>
            <FacesStep presenterId={presenterId} look={look} quotes={quotes} busy={busy} isOwner={isOwner} canOpen={canOpen} />
          </Step>
          <Step n={3} id="keyframes" title="Make the keyframes" state={!pickedFront ? 'todo' : viewsReady ? 'done' : 'current'} focus={focusStep === 'keyframes'}>
            {pickedFront ? (
              <ViewsStep presenterId={presenterId} look={look} quotes={quotes} busy={busy} isOwner={isOwner} canOpen={canOpen} currency={currency} />
            ) : (
              <p className="text-sm text-slate">Pick the face first. The side view and the keyframes are made from it.</p>
            )}
          </Step>
          <Step n={4} id="voice" title="Listen to the voice" state={draft.voice.kind !== 'preset' || draft.voiceSample ? 'done' : 'current'} focus={focusStep === 'voice'}>
            <VoiceStep presenterId={presenterId} look={look} quotes={quotes} busy={busy} isOwner={isOwner} canOpen={canOpen} />
          </Step>
        </>
      ) : null}

      {!describing ? (
        <Step n={5} id="review" title="Review and approve" state={final ? 'current' : viewsReady ? 'current' : 'todo'} phase={final ? 'approve' : viewsReady ? 'keep' : 'todo'} focus={focusStep === 'review'}>
          <div className="space-y-5">
            {final ? <LookReview look={look} canOpen={canOpen} currency={currency} /> : null}
            {isOwner && !carried && needsFinal && look.canFinalize && !busy ? (
              <FinalizeForm presenterId={presenterId} look={look} canOpen={canOpen} again={Boolean(final)} />
            ) : !final ? (
              <p className="text-sm text-slate">Make the close-up and medium keyframes first. Then keep the stills and approve the character.</p>
            ) : null}
            {isOwner && final && look.canApprove ? <ApproveForm presenterId={presenterId} look={look} /> : null}
          </div>
        </Step>
      ) : null}
    </div>
  );
}
