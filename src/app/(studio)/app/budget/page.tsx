import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney } from '@/lib/money';
import { formatPeriod } from '@/lib/time';
import type { CurrencyLedger } from '@/server/commerce';
import { budgetView, type BudgetView, type CeilingLine, type ReservationView } from '@/server/measurement';
import {
  ActionForm,
  Callout,
  Card,
  DataTable,
  EmptyState,
  EVIDENCE_LABELS,
  EvidenceLabel,
  KeyValueRows,
  Meter,
  Money,
  MoneyField,
  PageHeader,
  StatTiles,
  StatusChip,
  SubmitButton,
  Timestamp,
  type Column,
} from '@/ui';
import { PeriodNav, periodParam } from '../revenue/_parts/period';
import { approveBudgetAction } from './actions';

export const metadata: Metadata = { title: 'Budget' };

/** How a settled realistic presenter cost is known (presenter-video design §12). */
const COST_BASIS_WORD: Record<NonNullable<ReservationView['costBasis']>, string> = {
  billed: 'Billed',
  quoted: 'Quoted',
  modeled: 'Modeled',
  unbilled_estimate: 'Unbilled estimate',
};

function ApproveForm({
  period,
  label,
  currency,
  capMinor,
  fixedMinor,
  cta,
}: {
  period: string;
  label: string;
  currency: string;
  capMinor: number;
  fixedMinor: number;
  cta: string;
}) {
  return (
    <ActionForm action={approveBudgetAction} successMessage={`The ${label} budget is approved.`} aria-label={`Approve the ${label} budget`}>
      <input type="hidden" name="period" value={period} />
      <div className="grid gap-4 sm:grid-cols-2">
        <MoneyField name="cap" label="Monthly limit" currency={currency} defaultMinor={capMinor} hint="The most the studio may commit this month." />
        <MoneyField name="fixed" label="Fixed tools" currency={currency} defaultMinor={fixedMinor} hint="Committed as soon as the month is approved." />
      </div>
      <div>
        <SubmitButton pendingLabel="Approving…">{cta}</SubmitButton>
      </div>
    </ActionForm>
  );
}

function CeilingList({ lines, currency }: { lines: CeilingLine[]; currency: string }) {
  return (
    <KeyValueRows
      rows={lines.map((l) => ({
        label: l.title,
        value:
          l.amountMinor === null ? null : (
            <>
              <Money minor={l.amountMinor} currency={currency} /> <EvidenceLabel kind={l.evidence} className="ml-2" />
            </>
          ),
        hint: l.note,
      }))}
    />
  );
}

function Ledger({ block, note }: { block: CurrencyLedger; note: string }) {
  const columns: Column<{ key: string; title: string; amountMinor: number; entries: number | null; label: CurrencyLedger['label'] }>[] = [
    { key: 'title', header: 'Line', primary: true, cell: (l) => l.title },
    { key: 'entries', header: 'Entries', numeric: true, cell: (l) => l.entries },
    // Plain word: an EvidenceLabel's screen-reader text is absolutely positioned and would escape the scroll box.
    { key: 'label', header: 'Evidence', cell: (l) => <span className="text-slate">{EVIDENCE_LABELS[l.label].label}</span> },
    { key: 'amount', header: 'Amount', numeric: true, cell: (l) => <Money minor={l.amountMinor} currency={block.currency} /> },
  ];
  return (
    <Card title={`Monthly ledger (${block.currency})`} eyebrow="From the payment ledger" padded={false}>
      <DataTable
        caption={`Ledger lines in ${block.currency}`}
        mobile="scroll"
        minWidth="28rem"
        columns={columns}
        rows={block.lines.map((l) => ({ key: l.kind, ...l }))}
        rowKey={(l) => l.key}
        footer={[{ key: 'total', title: 'After listed costs', amountMinor: block.afterListedCostsMinor, entries: null, label: block.label }]}
      />
      <p className="border-t border-line px-4 py-3 text-sm leading-5 text-slate sm:px-5">{note}</p>
    </Card>
  );
}

function BreakEvenCard({ view }: { view: BudgetView }) {
  const b = view.breakEven;
  const c = view.currency;
  return (
    <Card title="Break-even" eyebrow="Orders needed this month">
      {b ? (
        <>
          <KeyValueRows
            rows={[
              {
                label: 'Kept per order',
                value: (
                  <>
                    <Money minor={b.marginPerOrderMinor} currency={c} /> <EvidenceLabel kind="modeled" className="ml-2" />
                  </>
                ),
                hint: `${formatMoney(b.priceMinor, c)} price less the assumed ${formatMoney(b.feeMinor, c)} fee.`,
              },
              { label: 'Operating costs', value: <Money minor={b.operatingMinor} currency={c} />, hint: 'Fixed tools, production and model usage.' },
              {
                label: 'Sales to cover them',
                value: b.ordersNeeded === null ? null : `${b.ordersNeeded} orders`,
                hint: `${b.ordersNeeded ?? '—'} × ${formatMoney(b.marginPerOrderMinor, c)} covers ${formatMoney(b.operatingMinor, c)}.`,
              },
              {
                label: 'With one full refund',
                value: b.ordersNeededWithOneRefund === null ? null : `${b.ordersNeededWithOneRefund} gross orders`,
                hint: `The refunded order still pays its fee, so the orders must cover ${formatMoney(b.withRefundTargetMinor, c)}.`,
              },
            ]}
          />
          <p className="mt-3 text-sm leading-5 text-slate">{b.basis}</p>
        </>
      ) : (
        <p className="text-[0.9375rem] leading-6 text-slate">{view.breakEvenMissing}</p>
      )}
    </Card>
  );
}

/** Budget, ledger and break-even (REQUIREMENTS B1–B7, Q4). */
export default async function BudgetPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const { period, current } = await periodParam(ctx, await searchParams);
  const view = await budgetView(ctx, period);
  const isOwner = ctx.actor.role === 'owner';
  const tz = ctx.workspace.settings.timezone;
  const c = view.currency;
  const money = (minor: number) => formatMoney(minor, c);

  const reservationColumns: Column<ReservationView>[] = [
    { key: 'purpose', header: 'Work', primary: true, cell: (r) => r.purpose },
    { key: 'status', header: 'Status', cell: (r) => <StatusChip status={r.status} /> },
    { key: 'max', header: 'Reserved up to', numeric: true, cell: (r) => <Money minor={r.estimateMaxMinor} currency={c} /> },
    { key: 'actual', header: 'Actual', numeric: true, cell: (r) => (r.actualMinor === null ? null : <Money minor={r.actualMinor} currency={c} />) },
    {
      key: 'basis',
      header: 'Known as',
      cell: (r) => (r.costBasis ? COST_BASIS_WORD[r.costBasis] : null),
    },
    { key: 'committed', header: 'Holds now', numeric: true, cell: (r) => <Money minor={r.committedMinor} currency={c} /> },
    { key: 'when', header: 'Reserved', cell: (r) => <Timestamp at={r.createdAt} timeZone={tz} /> },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Budget"
        description="The hard monthly limit on what the studio can authorize, what is committed against it, and what sits outside it."
        actions={<PeriodNav basePath="/app/budget" period={period} current={current} />}
      />
      <div className="space-y-6">
        {view.budget && view.tiles ? (
          <>
            <StatTiles
              tiles={[
                { label: 'Operating limit', value: <Money minor={view.tiles.capMinor} currency={c} />, hint: view.periodLabel, evidence: 'observed', tone: 'dark' },
                { label: 'Fixed tools', value: <Money minor={view.tiles.fixedMinor} currency={c} />, evidence: 'observed' },
                {
                  label: 'Committed to work',
                  value: <Money minor={view.tiles.workMinor} currency={c} />,
                  hint:
                    view.tiles.settledClips > 0 ? `${view.tiles.settledClips} finished ${view.tiles.settledClips === 1 ? 'clip' : 'clips'} and reservations` : 'Reserved and spent',
                  evidence: 'observed',
                },
                {
                  label: view.tiles.overMinor > 0 ? 'Over the limit' : 'Uncommitted',
                  value: <Money minor={view.tiles.overMinor > 0 ? view.tiles.overMinor : view.tiles.uncommittedMinor} currency={c} />,
                  hint: view.tiles.overMinor > 0 ? 'New paid work is held' : 'Keep this free for tests with a purpose',
                  evidence: 'observed',
                  tone: 'wash',
                },
              ]}
            />
            <Card>
              <Meter
                label={`Operating limit, ${view.periodLabel}`}
                max={view.budget.capMinor}
                format={money}
                remainderLabel="Uncommitted"
                segments={[
                  { label: 'Fixed tools', value: view.budget.fixedMinor, tone: 'ink' },
                  { label: 'Spent', value: view.budget.spentMinor, tone: 'violet' },
                  { label: 'Reserved', value: view.budget.reservedMinor, tone: 'lavender' },
                  { label: 'Model usage', value: view.budget.aiMinor, tone: 'mint' },
                ]}
              />
            </Card>
          </>
        ) : (
          <Callout tone="held" title={`No budget for ${view.periodLabel}`}>
            Nothing that costs money can start this month until an owner approves a limit. Each month needs its own.
          </Callout>
        )}

        {!view.budget && isOwner && period >= current ? (
          <Card title={`Approve the ${view.periodLabel} budget`}>
            <ApproveForm
              period={view.period}
              label={view.periodLabel}
              currency={c}
              capMinor={view.next.suggestedCapMinor}
              fixedMinor={view.next.suggestedFixedMinor}
              cta={`Approve ${view.periodLabel}`}
            />
          </Card>
        ) : null}

        <Card title="Reservations" eyebrow="Reserved before each job starts" padded={false}>
          <DataTable
            caption="Cost reservations this month"
            mobile="scroll"
            minWidth="40rem"
            columns={reservationColumns}
            rows={view.reservations}
            rowKey={(r) => r.id}
            empty={
              <EmptyState variant="plain" icon="wallet" title="No reservations this month">
                Each paid job reserves its maximum cost here before it starts.
              </EmptyState>
            }
          />
          <ul className="list-disc space-y-1 border-t border-line px-8 py-3 text-sm leading-5 text-slate">
            {view.rules.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </Card>

        {view.presenterCosts.length > 0 ? (
          <Card title="Realistic presenter costs" eyebrow="Settled this month, by how each amount is known">
            <KeyValueRows
              rows={view.presenterCosts.map((line) => ({
                label: line.title,
                value: (
                  <>
                    <Money minor={line.amountMinor} currency={c} />{' '}
                    <span className="text-sm text-slate">
                      ({line.count} {line.count === 1 ? 'step' : 'steps'})
                    </span>
                  </>
                ),
                hint: line.note,
              }))}
            />
            <p className="mt-3 text-sm leading-5 text-slate">Part of production. Each step was quoted and reserved before it was sent.</p>
          </Card>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="What the limit covers">
            <CeilingList lines={view.covered} currency={c} />
          </Card>
          <Card title="Listed separately" eyebrow="Not covered by the limit">
            <CeilingList lines={view.separate} currency={c} />
          </Card>
        </div>

        {view.ledger.currencies.length > 0 ? (
          view.ledger.currencies.map((block) => <Ledger key={block.currency} block={block} note={view.ledger.note} />)
        ) : (
          <Card title="Monthly ledger">
            <p className="text-[0.9375rem] leading-6 text-slate">Nothing is in the ledger for {view.periodLabel}.</p>
          </Card>
        )}

        <BreakEvenCard view={view} />

        <Card title={`Next month: ${view.next.periodLabel}`} eyebrow="A future month requires its own budget">
          {view.next.budget ? (
            <p className="text-[0.9375rem] leading-6 text-ink">
              Approved: {money(view.next.budget.capMinor)} limit with {money(view.next.budget.fixedMinor)} fixed tools.
            </p>
          ) : isOwner ? (
            <ApproveForm
              period={view.next.period}
              label={formatPeriod(view.next.period)}
              currency={c}
              capMinor={view.next.suggestedCapMinor}
              fixedMinor={view.next.suggestedFixedMinor}
              cta={`Approve ${view.next.periodLabel}`}
            />
          ) : (
            <p className="text-[0.9375rem] leading-6 text-slate">Not approved yet. Only an owner can approve a month’s budget.</p>
          )}
        </Card>
      </div>
    </>
  );
}
