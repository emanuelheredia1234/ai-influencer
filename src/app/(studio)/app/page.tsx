import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { AttentionKind } from '@/db/types';
import { formatPeriod } from '@/lib/time';
import { percentText } from '@/server/measurement';
import { ownerQueue, type QueueItem } from '@/server/operations';
import {
  Callout,
  Card,
  Chip,
  ConfirmButton,
  EmptyState,
  EvidenceLabel,
  KeyValueRows,
  LinkButton,
  Money,
  NumberedSteps,
  PageHeader,
  StatTiles,
  StatusChip,
  Timestamp,
  type ChipTone,
} from '@/ui';
import { decideWeeklyReviewAction } from './preview/actions';

export const metadata: Metadata = { title: 'Home' };

const TONE: Record<AttentionKind, ChipTone> = { held: 'held', review: 'review', done: 'done', info: 'neutral' };

function QueueRow({ item, timeZone }: { item: QueueItem; timeZone: string }) {
  return (
    <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:px-5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={TONE[item.kind]}>{item.chip}</Chip>
          <p className="font-semibold leading-6 text-ink">{item.title}</p>
        </div>
        <p className="mt-1 text-[0.9375rem] leading-6 text-slate [overflow-wrap:anywhere]">{item.body}</p>
        <p className="mt-1 text-sm text-slate">
          Updated <Timestamp at={item.updatedAt} timeZone={timeZone} mode="relative" />
        </p>
      </div>
      <div className="flex-none">
        <LinkButton href={item.action.href} variant={item.kind === 'held' ? 'primary' : 'secondary'} size="sm">
          {item.action.label}
        </LinkButton>
      </div>
    </li>
  );
}

/** The owner console (REQUIREMENTS Q1–Q4): "What needs attention today?" */
export default async function HomePage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const isOwner = ctx.actor.role === 'owner';
  const queue = await ownerQueue(ctx);
  const t = queue.tiles;
  const weekly = queue.weekly;
  const proposalOpen = weekly?.source === 'stored' && weekly.decision?.decidedBy === 'ai';

  return (
    <>
      <PageHeader
        eyebrow="Home"
        title="What needs attention today?"
        description="One queue for the whole workspace. The studio prepares the next step, says what evidence is missing, and holds anything out of date until you decide."
        actions={
          canEdit ? (
            <LinkButton href="/app/campaigns/new" icon="megaphone">
              Build campaign preview
            </LinkButton>
          ) : null
        }
      />
      <div className="space-y-4">
        {queue.pause.pausedAt ? (
          <Callout tone="held" title="Marketing work is paused" action={<LinkButton href="/app/settings#pause" size="sm" variant="secondary">Open pause control</LinkButton>}>
            {queue.pause.reason ? `${queue.pause.reason}. ` : ''}Payments, deliveries, opt-outs and refunds keep working.
          </Callout>
        ) : null}

        <StatTiles
          tiles={[
            {
              label: 'Paid orders linked',
              value: t && t.linkedOrders !== null && t.paidOrders !== null ? `${t.linkedOrders} / ${t.paidOrders}` : null,
              hint: t?.linked ? `${percentText(t.linked.share)} linked to a source this month` : t?.paidOrders === 0 ? 'No paid orders this month yet' : 'Sales are not observable yet',
              evidence: t?.salesEvidence ?? 'unknown',
              tone: 'dark',
            },
            {
              label: t?.budgetTile?.label ?? 'Unused budget',
              value: t?.budgetTile ? <Money minor={t.budgetTile.amountMinor} currency={t.budgetTile.currency} /> : null,
              hint: t?.budgetTile ? formatPeriod(t.budgetTile.period) : 'No budget approved',
            },
            {
              label: 'Offers on hold',
              value: t ? String(t.offersOnHold) : null,
              hint: t && t.offersOnHold > 0 ? 'Price or evidence to confirm' : 'Nothing on hold',
            },
          ]}
        />
        {queue.tilesError ? (
          <Callout tone="warning" title="The header numbers could not be computed">
            {queue.tilesError}
          </Callout>
        ) : null}

        <Card title="Queue" padded={false} actions={<span className="text-sm text-slate">{queue.counts.held} held · {queue.counts.review} to review</span>}>
          {queue.items.length === 0 ? (
            <EmptyState variant="plain" icon="check" title="Nothing needs you right now" action={canEdit ? <LinkButton href="/app/campaigns/new" icon="megaphone">Build campaign preview</LinkButton> : undefined}>
              Held work, decisions and finished work worth a look appear here, each with one action.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {queue.items.map((item) => (
                <QueueRow key={item.id} item={item} timeZone={timeZone} />
              ))}
            </ul>
          )}
        </Card>

        {queue.previews.length > 0 ? (
          <Card title="Campaign previews" padded={false}>
            <ul className="divide-y divide-line">
              {queue.previews.map((run) => (
                <li key={run.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
                  <div className="min-w-0">
                    <Link href={`/app/preview/${run.id}`} className="font-semibold text-violet underline-offset-2 hover:underline">
                      {run.productName ?? 'Product'}
                      {run.campaignCode ? ` · ${run.campaignCode}` : ''}
                    </Link>
                    <p className="text-sm text-slate">
                      Started <Timestamp at={run.createdAt} timeZone={timeZone} mode="relative" />
                    </p>
                  </div>
                  <StatusChip status={run.inProgress ? 'running' : run.status} />
                </li>
              ))}
            </ul>
          </Card>
        ) : null}

        <Card id="weekly-review" eyebrow={weekly ? `Weekly review · ${weekly.week}` : 'Weekly review'} title={weekly ? weekly.experiment.title : 'This week’s experiment'}>
          {weekly ? (
            <div className="space-y-4">
              <p className="text-[0.9375rem] leading-6 text-slate">{weekly.experiment.nextStep}</p>
              <KeyValueRows
                rows={[
                  {
                    label: 'Estimated cost',
                    value: <Money minor={weekly.experiment.estimatedCostMinor} currency={weekly.experiment.currency} />,
                    hint: weekly.experiment.costBasis,
                  },
                  { label: 'Uncertainty', value: weekly.experiment.uncertainty },
                  { label: 'Rollback version', value: weekly.rollback.description },
                  ...weekly.evidence.map((e) => ({
                    label: e.label,
                    value: (
                      <span>
                        {e.value} <EvidenceLabel kind={e.evidence} className="ml-1" />
                      </span>
                    ),
                  })),
                ]}
              />
              <div>
                <h3 className="mb-2 font-semibold text-ink">The three questions</h3>
                <NumberedSteps steps={weekly.questions.map((q) => ({ title: q.question, body: q.answer }))} />
              </div>
              {weekly.decision ? (
                <p className="text-sm text-slate">
                  {weekly.decision.decision} · <Timestamp at={weekly.decision.decidedAt} timeZone={timeZone} />
                  {weekly.proposedAt ? (
                    <>
                      {' '}
                      · Proposal as recorded <Timestamp at={weekly.proposedAt} timeZone={timeZone} />
                    </>
                  ) : null}
                </p>
              ) : (
                <p className="text-sm text-slate">Computed from today’s numbers. The studio records this week’s proposal when the weekly review runs; you decide on that record.</p>
              )}
              {isOwner && proposalOpen ? (
                <div className="flex flex-wrap gap-2">
                  <ConfirmButton
                    action={decideWeeklyReviewAction.bind(null, weekly.week, 'accept')}
                    title="Accept this week’s experiment?"
                    body="This records your decision. Nothing is rendered, published or charged until you approve each step."
                    confirmLabel="Accept experiment"
                  >
                    Accept experiment
                  </ConfirmButton>
                  <ConfirmButton
                    action={decideWeeklyReviewAction.bind(null, weekly.week, 'keep')}
                    title="Keep the current version?"
                    body={weekly.rollback.description}
                    confirmLabel="Keep current version"
                    variant="secondary"
                  >
                    Keep current version
                  </ConfirmButton>
                </div>
              ) : null}
            </div>
          ) : (
            <Callout tone="warning" title="The weekly review could not be prepared">
              {queue.weeklyError ?? 'Try again later.'}
            </Callout>
          )}
        </Card>
      </div>
    </>
  );
}
