import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { experimentCounts, listExperiments, trafficFormOptions, type Experiment } from '@/server/traffic';
import {
  ActionForm,
  Callout,
  Card,
  ConfirmButton,
  EmptyState,
  EvidenceLabel,
  KeyValueRows,
  PageHeader,
  Select,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
  Timestamp,
} from '@/ui';
import { createExperimentAction, decideExperimentAction, pauseExperimentAction, rollbackExperimentAction, startExperimentAction } from './actions';

export const metadata: Metadata = { title: 'Experiments' };

const pct = (v: number | null | undefined, digits = 1) => (v === null || v === undefined || !Number.isFinite(v) ? null : `${(v * 100).toFixed(digits)}%`);

const DECISION: Record<NonNullable<Experiment['decision']>, string> = {
  keep_original: 'Original kept (variant did worse)',
  ship_variant: 'Variant published',
  inconclusive: 'Inconclusive: original kept',
};

export default async function ExperimentsPage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const experiments = await listExperiments(ctx);
  const options = await trafficFormOptions(ctx);
  const pageSlug = new Map(options.pages.map((p) => [p.id, p.slug]));
  const versionLabel = new Map(options.versions.map((v) => [v.id, v.label]));
  const live = new Map<string, Awaited<ReturnType<typeof experimentCounts>>>();
  for (const exp of experiments) {
    if (exp.status === 'running' || exp.status === 'paused' || exp.status === 'waiting_window') live.set(exp.id, await experimentCounts(ctx, exp));
  }
  const testable = options.versions.filter((v) => {
    const page = options.pages.find((p) => p.id === v.landingPageId);
    return page && page.currentVersionId !== v.id && v.status !== 'retired' && v.status !== 'on_hold';
  });

  return (
    <>
      <PageHeader
        eyebrow="Measure"
        title="Experiments"
        description="One controlled page test at a time: 50/50, stable per visitor, with its stopping rule fixed before launch. Price and budget never change."
      />
      <div className="space-y-4">
        {experiments.length === 0 ? (
          <EmptyState icon="flask" title="No page tests yet">
            Save a second version of a landing page, approve it, then set up a test below.
          </EmptyState>
        ) : null}

        {experiments.map((exp) => {
          const counts = live.get(exp.id);
          const result = exp.result;
          return (
            <Card
              key={exp.id}
              title={exp.name}
              eyebrow={`/p/${pageSlug.get(exp.landingPageId) ?? '?'} · ${versionLabel.get(exp.controlVersionId) ?? 'original'} vs ${versionLabel.get(exp.variantVersionId) ?? 'variant'}`}
              actions={<StatusChip status={exp.status} />}
            >
              <div className="grid gap-4 md:grid-cols-2">
                <KeyValueRows
                  rows={[
                    { label: 'Baseline conversion', value: pct(exp.baselineRate) },
                    { label: 'Smallest lift worth acting on', value: pct(exp.minDetectableEffect) },
                    { label: 'Visitors per version', value: exp.sampleSizePerArm.toLocaleString('en-US') },
                    { label: 'Longest run', value: `${exp.maxDurationDays} days, then ${exp.purchaseWindowDays}-day purchase window` },
                    { label: 'Pause if no page events for', value: `${exp.trackingLossMinutes} minutes while clicks arrive` },
                    { label: 'Started', value: exp.startedAt ? <Timestamp at={exp.startedAt} timeZone={timeZone} /> : null },
                  ]}
                />
                <div className="space-y-3">
                  {result ? (
                    <KeyValueRows
                      rows={[
                        { label: 'Original', value: `${pct(result.control.rate)} (${result.control.orders} of ${result.control.exposures})` },
                        { label: 'Variant', value: `${pct(result.variant.rate)} (${result.variant.orders} of ${result.variant.exposures})` },
                        {
                          label: 'Difference, 95% interval',
                          value: `${pct(result.absoluteDiff)} (${pct(result.ci95[0])} to ${pct(result.ci95[1])})`,
                          hint: <EvidenceLabel kind="observed" />,
                        },
                        { label: 'Refunds', value: `${result.refunds.control} / ${result.refunds.variant}` },
                        { label: 'Page errors', value: `${result.pageErrors.control} / ${result.pageErrors.variant}` },
                      ]}
                    />
                  ) : counts ? (
                    <KeyValueRows
                      rows={[
                        { label: 'Exposed, original', value: counts.control.exposures, hint: <EvidenceLabel kind="observed" /> },
                        { label: 'Exposed, variant', value: counts.variant.exposures, hint: <EvidenceLabel kind="observed" /> },
                        { label: 'Paid orders so far', value: `${counts.control.orders} / ${counts.variant.orders}` },
                      ]}
                    />
                  ) : (
                    <p className="text-sm text-slate">No visitors yet.</p>
                  )}
                  {exp.pauseReason && exp.status === 'paused' ? <Callout tone="held" title="Paused">{exp.pauseReason}</Callout> : null}
                  {exp.decisionNote ? <p className="text-sm leading-6 text-ink">{exp.decisionNote}</p> : null}
                  {exp.decision ? (
                    <p className="text-sm text-slate">
                      Decision: {DECISION[exp.decision]} · by {exp.decidedBy === 'system' ? 'the stopping rule' : 'the owner'}
                      {exp.rollbackVersionId ? ` · rollback version ${versionLabel.get(exp.rollbackVersionId) ?? ''}` : ''}
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                {isOwner && (exp.status === 'draft' || exp.status === 'paused') ? (
                  <ConfirmButton
                    action={startExperimentAction.bind(null, exp.id)}
                    title={exp.status === 'draft' ? 'Start this page test?' : 'Resume this page test?'}
                    body="Half of the measured visitors see the variant, always the same half. The price and the budget stay as they are."
                    confirmLabel={exp.status === 'draft' ? 'Start test' : 'Resume test'}
                  >
                    {exp.status === 'draft' ? 'Start' : 'Resume'}
                  </ConfirmButton>
                ) : null}
                {canEdit && exp.status === 'running' ? (
                  <ConfirmButton
                    action={pauseExperimentAction.bind(null, exp.id)}
                    title="Pause this page test?"
                    body="Everyone sees the original until you resume it."
                    confirmLabel="Pause"
                    variant="secondary"
                    icon="pause"
                  >
                    Pause
                  </ConfirmButton>
                ) : null}
                {isOwner && exp.status === 'ready_to_decide' ? (
                  <>
                    <ConfirmButton
                      action={decideExperimentAction.bind(null, exp.id, 'ship_variant')}
                      title="Publish the variant?"
                      body="Visitors see the variant from now on. The original stays as the rollback version."
                      confirmLabel="Publish variant"
                    >
                      Publish variant
                    </ConfirmButton>
                    <ConfirmButton
                      action={decideExperimentAction.bind(null, exp.id, 'keep_original')}
                      title="Keep the original?"
                      body="Nothing changes on the page; the decision is recorded."
                      confirmLabel="Keep original"
                      variant="secondary"
                    >
                      Keep original
                    </ConfirmButton>
                  </>
                ) : null}
                {isOwner && exp.status === 'decided' && exp.decision === 'ship_variant' ? (
                  <ConfirmButton
                    action={rollbackExperimentAction.bind(null, exp.id)}
                    title="Roll back to the original?"
                    body="Visitors see the original version again right away."
                    confirmLabel="Roll back"
                    variant="secondary"
                    icon="swap"
                  >
                    Roll back
                  </ConfirmButton>
                ) : null}
              </div>
            </Card>
          );
        })}

        {canEdit && options.pages.some((p) => p.currentVersionId) && testable.length > 0 ? (
          <Card title="New page test" eyebrow="Stopping rule first">
            <ActionForm action={createExperimentAction} resetOnSuccess successMessage="Test drafted. The owner can start it." aria-label="Set up a page test">
              <div className="grid gap-4 sm:grid-cols-2">
                <Select
                  name="landingPageId"
                  label="Page"
                  required
                  placeholder="Choose a page"
                  options={options.pages.filter((p) => p.currentVersionId).map((p) => ({ value: p.id, label: `/p/${p.slug}` }))}
                  hint="The version live now is the original."
                />
                <Select
                  name="variantVersionId"
                  label="Variant"
                  required
                  placeholder="Choose a version"
                  options={testable.map((v) => ({ value: v.id, label: `/p/${pageSlug.get(v.landingPageId)} · ${v.label} (#${v.versionNo})` }))}
                  hint="Approve it on the page first."
                />
                <TextField name="name" label="Name" required maxLength={120} />
                <TextField name="baselineRate" label="Baseline paid conversion (%)" required inputMode="decimal" hint="From recent sessions, e.g. 4." />
                <TextField name="minDetectableEffect" label="Smallest improvement worth acting on (points)" required inputMode="decimal" hint="e.g. 2 means 4% → 6%." />
                <TextField name="sampleSizePerArm" label="Visitors per version" optional inputMode="numeric" hint="Empty: computed for 95% confidence and 80% power." />
                <TextField name="maxDurationDays" label="Longest run (days)" required inputMode="numeric" defaultValue="28" />
                <TextField name="purchaseWindowDays" label="Purchase window (days)" optional inputMode="numeric" defaultValue={String(ctx.workspace.settings.attributionWindowDays)} />
                <TextField name="trackingLossMinutes" label="Pause after quiet (minutes)" optional inputMode="numeric" defaultValue="120" />
              </div>
              <TextArea name="hypothesis" label="What you expect and why" optional rows={2} className="mt-4" />
              <div className="mt-4">
                <SubmitButton icon="flask" pendingLabel="Saving…">
                  Save test
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : canEdit ? (
          <Callout tone="info" title="Nothing to test yet">
            A page test needs a published landing page and a second, approved version of it.
          </Callout>
        ) : null}
      </div>
    </>
  );
}
