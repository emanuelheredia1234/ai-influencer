import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { getPreviewRun, type PreviewRunView } from '@/server/operations';
import {
  Callout,
  Card,
  Chip,
  ConfirmButton,
  DataTable,
  KeyValueRows,
  LinkButton,
  Money,
  PageHeader,
  StatusChip,
  Stepper,
  Timestamp,
  type Column,
  type PipelineStep,
} from '@/ui';
import { resumePreviewAction } from '../actions';
import { PilotWeeks } from '../../campaigns/_parts/pilot-weeks';
import { AutoRefresh } from './auto-refresh';

export const metadata: Metadata = { title: 'Campaign preview' };

type Step = PreviewRunView['steps'][number];

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function stepperState(step: Step): PipelineStep['state'] {
  return step.state === 'running' ? 'current' : step.state;
}

function StepDetail({ step, run }: { step: Step; run: PreviewRunView }) {
  const o = step.output;
  if (step.key === 'creative') {
    const drafts = Array.isArray(o.drafts) ? (o.drafts as { creativeId: string; code: string; label: string; revisionNo: number | null; scenes: number; problems: string[] }[]) : [];
    const columns: Column<(typeof drafts)[number]>[] = [
      { key: 'code', header: 'Draft', primary: true, cell: (d) => `${d.label} ${d.code}` },
      { key: 'rev', header: 'Revision', numeric: true, cell: (d) => d.revisionNo },
      { key: 'scenes', header: 'Scenes', numeric: true, cell: (d) => d.scenes },
      { key: 'problems', header: 'Before approval', long: true, cell: (d) => (d.problems.length ? d.problems.join(' ') : 'Ready for your review') },
    ];
    return (
      <div className="space-y-3">
        {str(o.presenterNote) ? <p className="text-sm text-slate">{str(o.presenterNote)}</p> : null}
        {drafts.length > 0 ? <DataTable caption="Drafts" columns={columns} rows={drafts} rowKey={(d) => d.creativeId} /> : null}
        {strings(o.notes).map((n) => (
          <p key={n} className="text-sm text-slate">
            {n}
          </p>
        ))}
        {run.campaignId ? (
          <LinkButton href={`/app/campaigns/${run.campaignId}`} size="sm" variant="secondary">
            Open storyboards
          </LinkButton>
        ) : null}
      </div>
    );
  }
  if (step.key === 'distribution') {
    const channels = Array.isArray(o.channels) ? (o.channels as { channel: string; label: string; rule: string; fallback: string }[]) : [];
    const columns: Column<(typeof channels)[number]>[] = [
      { key: 'label', header: 'Channel', primary: true, cell: (c) => c.label },
      { key: 'rule', header: 'Release rule', long: true, cell: (c) => c.rule },
      { key: 'fallback', header: 'Export fallback', long: true, cell: (c) => c.fallback },
    ];
    return (
      <div className="space-y-3">
        <DataTable caption="Channel rules" columns={columns} rows={channels} rowKey={(c) => c.channel} />
        <p className="text-sm text-slate">Each export package: {strings(o.packageContents).join(', ').toLowerCase()}. The first public release always needs your approval.</p>
      </div>
    );
  }
  if (step.key === 'measurement') {
    const route = (o.route ?? {}) as { output?: string; measure?: string };
    return (
      <KeyValueRows
        rows={[
          { label: 'Destination', value: str(o.accessLabel) },
          { label: 'First useful output', value: route.output ?? null },
          { label: 'Measure when connected', value: route.measure ?? null },
          { label: 'Can be observed', value: strings(o.available).join('; ') || null },
          { label: 'Stays unknown', value: strings(o.unknown).join('; ') || null },
          { label: 'Attribution', value: str(o.attribution) },
          ...strings(o.notes).map((n, i) => ({ label: i === 0 ? 'Note' : 'Also', value: n })),
        ]}
      />
    );
  }
  return null;
}

/** Progress of one "Build campaign preview" run (REQUIREMENTS W1, S4). */
export default async function PreviewRunPage({ params }: { params: Promise<{ runId: string }> }) {
  const ctx = await getPageCtx();
  const { runId } = await params;
  const run = await getPreviewRun(ctx, runId);
  if (!run) notFound();
  const timeZone = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const held = run.steps.filter((s) => s.state === 'held');
  const plan = run.plan;

  return (
    <>
      <PageHeader
        back={{ href: '/app/preview', label: 'Previews' }}
        eyebrow="Campaign preview"
        title={run.productName ?? 'Campaign preview'}
        chip={<StatusChip status={run.inProgress ? 'running' : run.status} />}
        description={
          <>
            Started <Timestamp at={run.createdAt} timeZone={timeZone} />. Preview only: nothing is published, no price changes and no render is paid for.
          </>
        }
        actions={
          run.campaignId ? (
            <LinkButton href={`/app/campaigns/${run.campaignId}`} variant="secondary">
              Open campaign {run.campaignCode ?? ''}
            </LinkButton>
          ) : null
        }
      />
      <div className="space-y-4">
        <Card title="Progress">
          <Stepper
            label="Preview steps"
            steps={run.steps.map((s) => ({
              label: s.label,
              state: stepperState(s),
              detail: s.state === 'held' ? (s.reasons[0]?.message ?? s.summary) : s.state === 'todo' ? undefined : s.summary || undefined,
            }))}
          />
          <div className="mt-3">
            <AutoRefresh active={run.inProgress} />
          </div>
        </Card>

        {run.status === 'ready' && held.length === 0 ? (
          <Callout tone="success" title="The preview is ready" action={run.campaignId ? <LinkButton href={`/app/campaigns/${run.campaignId}`} size="sm">Review the drafts</LinkButton> : undefined}>
            Review the product tour and the worked example before paying for a render.
          </Callout>
        ) : null}
        {run.status === 'ready' && held.length > 0 ? (
          <Callout tone="held" title={`The drafts are ready; ${held.length} ${held.length === 1 ? 'step is' : 'steps are'} held`}>
            Each held step says why below. The preview itself is complete; what is held is the next real step (a render or a release).
          </Callout>
        ) : null}
        {run.stopReason && run.status !== 'ready' ? (
          <Callout
            tone={run.status === 'failed' ? 'held' : 'warning'}
            title={run.status === 'cancelled' ? 'The preview stopped' : run.status === 'failed' ? 'The preview failed' : 'The preview waits for you'}
            action={
              canEdit && run.canResume ? (
                <ConfirmButton action={resumePreviewAction.bind(null, run.id)} title="Resume this preview?" body="Finished steps stay finished; the stopped step runs again." confirmLabel="Resume preview" size="sm">
                  Resume preview
                </ConfirmButton>
              ) : undefined
            }
          >
            {run.stopReason}
          </Callout>
        ) : null}

        {plan ? (
          <Card eyebrow="Coordinator plan" title="Plan, cost ceiling and stop date">
            <p className="mb-3 text-[0.9375rem] leading-6 text-ink">{plan.summary}</p>
            <KeyValueRows
              rows={[
                { label: 'Cost ceiling', value: <Money minor={plan.costCeilingMinor} currency={plan.currency} />, hint: plan.ceilingBasis },
                { label: 'Stop date', value: plan.stopDate },
                { label: 'Wording', value: plan.modelText ? 'Proposed by the studio’s model; every action is taken by code' : 'Written by the studio’s rules (the model was not available)' },
              ]}
            />
            <ol className="mt-4 space-y-3">
              {plan.priorities.map((p, i) => (
                <li key={p.title} className="flex gap-3">
                  <span aria-hidden="true" className="num flex size-7 flex-none items-center justify-center rounded-full bg-wash text-sm text-violet">
                    {i + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="font-semibold leading-6 text-ink">
                      {p.title}{' '}
                      <span className="font-normal text-slate">
                        · {p.estimatedCostMinor > 0 ? <>up to <Money minor={p.estimatedCostMinor} currency={plan.currency} /></> : 'no cost'}
                      </span>
                    </p>
                    <p className="text-[0.9375rem] leading-6 text-slate">{p.reason}</p>
                  </div>
                </li>
              ))}
            </ol>
          </Card>
        ) : null}
        {plan?.weeks?.length ? (
          <Card eyebrow="Coordinator plan" title="Four-week pilot" padded={false}>
            <PilotWeeks weeks={plan.weeks} reportingWindowClosesOn={plan.reportingWindowClosesOn} />
          </Card>
        ) : null}

        {run.steps
          .filter((s) => s.state !== 'todo')
          .map((step) => (
            <Card key={step.key} eyebrow={step.does} title={step.label} actions={<StatusChip status={step.state === 'done' ? 'done' : step.state} />}>
              <div className="space-y-3">
                {step.summary ? <p className="text-[0.9375rem] leading-6 text-ink">{step.summary}</p> : null}
                {step.reasons.map((r) => (
                  <Callout
                    key={`${r.code}:${r.message}`}
                    tone="held"
                    title={<Chip tone="held">{r.code.replaceAll('_', ' ')}</Chip>}
                    action={r.href ? <LinkButton href={r.href} size="sm" variant="secondary">Review</LinkButton> : undefined}
                  >
                    {r.message}
                  </Callout>
                ))}
                <StepDetail step={step} run={run} />
              </div>
            </Card>
          ))}

        <p className="text-sm text-slate">
          Every step is in the <Link href={`/app/activity?product=${run.productId}`} className="text-violet underline">activity log</Link>.
        </p>
      </div>
    </>
  );
}
