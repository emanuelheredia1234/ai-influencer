import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney } from '@/lib/money';
import { formatPeriod } from '@/lib/time';
import {
  dashboard,
  evidenceOfBars,
  percentText,
  recommendation,
  roundMinor,
  type CurrencyDashboard,
  type Dashboard,
  type FunnelRow,
  type Recommendation,
  type StepReading,
} from '@/server/measurement';
import {
  BarRow,
  Callout,
  Card,
  Chip,
  DarkPanel,
  DataTable,
  EmptyState,
  EvidenceLabel,
  KeyValueRows,
  LinkButton,
  Money,
  PageHeader,
  StatTiles,
  type ChipTone,
  type Column,
} from '@/ui';
import { EvidenceLegend, columnEvidence, labeled, type ColumnEvidence } from './_parts/evidence';
import { PeriodNav, periodParam } from './_parts/period';

export const metadata: Metadata = { title: 'Revenue' };

const ANGLE_WORD: Record<FunnelRow['angle'], string> = {
  product_tour: 'Product tour',
  worked_example: 'Worked example',
  objection: 'Objection answered',
  custom: 'Other approach',
};

function count(value: number | null): ReactNode {
  return value === null ? null : value.toLocaleString('en-US');
}

function Tiles({ c }: { c: CurrencyDashboard }) {
  return (
    <StatTiles
      tiles={[
        {
          label: `After listed costs${c.currency !== 'USD' ? ` (${c.currency})` : ''}`,
          value: c.contributionMinor === null ? null : <Money minor={c.contributionMinor} currency={c.currency} />,
          hint: 'Before taxes, labor and other unlisted costs',
          evidence: c.contributionEvidence,
          tone: 'dark',
        },
        {
          label: 'Paid orders',
          value: count(c.paidOrders),
          hint: c.paidOrders === null ? 'No order feed yet' : undefined,
          evidence: c.salesEvidence,
        },
        {
          label: 'Full refunds',
          value: count(c.fullRefunds),
          evidence: c.salesEvidence,
        },
        {
          label: 'Orders linked',
          value: c.linked ? percentText(c.linked.share) : null,
          hint: c.linked ? c.linked.detail : undefined,
          evidence: c.linked ? 'observed' : 'unknown',
        },
      ]}
    />
  );
}

function Approaches({ c }: { c: CurrencyDashboard }) {
  if (c.approaches.length === 0) {
    return (
      <Card title="Contribution per approach" eyebrow="Before shared expenses">
        <p className="text-[0.9375rem] leading-6 text-slate">No order or production cost in {c.currency} is credited to a video this month.</p>
      </Card>
    );
  }
  const max = Math.max(...c.approaches.map((a) => Math.abs(a.contributionMinor)), 1);
  return (
    <Card title="Contribution per approach" eyebrow="Before shared expenses">
      <div className="divide-y divide-line">
        {c.approaches.map((a) => (
          <BarRow
            key={a.angle}
            label={
              <>
                {a.label} <EvidenceLabel kind={a.evidence} className="ml-1" />
              </>
            }
            value={Math.abs(a.contributionMinor)}
            max={max}
            tone={a.contributionMinor < 0 ? 'held' : 'violet'}
            display={<Money minor={a.contributionMinor} currency={c.currency} />}
            note={
              <>
                {a.orders} paid · sales <Money minor={a.salesMinor} currency={c.currency} /> − refunds <Money minor={a.refundsMinor} currency={c.currency} /> − fees{' '}
                <Money minor={a.feesMinor} currency={c.currency} /> − production <Money minor={a.productionMinor} currency={c.currency} />
              </>
            }
          />
        ))}
      </div>
    </Card>
  );
}

/**
 * Conversion per tracked session, per approach. A count ratio, not money: shown once for the
 * month, never repeated under each currency.
 */
function Conversion({ conversion }: { conversion: Dashboard['conversion'] }) {
  if (conversion.length === 0) return null;
  const convMax = Math.max(...conversion.map((r) => r.conversion ?? 0), 0.0001);
  return (
    <Card title="Conversion per tracked session" eyebrow="All currencies · videos with tracked sessions">
      <div className="divide-y divide-line">
        {conversion.map((r) => (
          <BarRow
            key={r.key}
            label={
              <>
                {r.label} <EvidenceLabel kind={r.evidence} className="ml-1" />
              </>
            }
            value={r.conversion}
            max={convMax}
            tone={r.key === 'total' ? 'ink' : 'lavender'}
            display={percentText(r.conversion, 2)}
            note={r.sessions === null ? 'Sessions are not measured for these links.' : `${r.paid ?? '—'} paid of ${r.sessions.toLocaleString('en-US')} sessions`}
          />
        ))}
      </div>
    </Card>
  );
}

function Excludes({ c }: { c: CurrencyDashboard }) {
  const rows = [
    {
      label: 'Approaches in the chart',
      value: (
        <>
          <Money minor={c.excludes.approachesMinor} currency={c.currency} /> <EvidenceLabel kind={evidenceOfBars(c.approaches)} className="ml-2" />
        </>
      ),
      hint: 'Sum of the bars above.',
    },
    ...c.excludes.lines.map((l) => ({
      label: l.title,
      value: (
        <>
          <Money minor={l.amountMinor} currency={c.currency} sign="always" /> <EvidenceLabel kind={l.evidence} className="ml-2" />
        </>
      ),
      hint: l.note,
    })),
    {
      label: 'After listed costs',
      value: (
        <>
          <strong>
            <Money minor={c.excludes.headlineMinor} currency={c.currency} />
          </strong>{' '}
          <EvidenceLabel kind={c.contributionEvidence} className="ml-2" />
        </>
      ),
      hint: c.excludes.reconciles ? 'Equals the headline tile.' : 'Does not match the ledger: check the postings.',
    },
  ];
  return (
    <Card title="What the chart excludes" eyebrow="Reconciles to the headline">
      <KeyValueRows rows={rows} />
    </Card>
  );
}

interface DisplayRow {
  key: string;
  name: ReactNode;
  views: number | null;
  clicks: number | null;
  sessions: number | null;
  starts: number | null;
  paid: number | null;
  refunds: number | null;
  conversion: number | null;
  labels: FunnelRow['labels'];
}

function Funnel({ dash }: { dash: Dashboard }) {
  const f = dash.funnel;
  // One label per column from the rows' own labels (only rows with a figure); "mixed" puts the
  // word on each figure instead.
  const ev = (key: keyof FunnelRow['labels'], value: (r: FunnelRow) => number | null) => columnEvidence(f.rows.filter((r) => value(r) !== null).map((r) => r.labels[key]));
  const col = {
    views: ev('views', (r) => r.views),
    clicks: ev('clicks', (r) => r.clicks),
    sessions: ev('sessions', (r) => r.sessions),
    starts: ev('starts', (r) => r.starts),
    paid: ev('paid', (r) => r.paid),
    refunds: ev('refunds', (r) => r.refunds),
  };
  const columns: Column<DisplayRow>[] = [
    { key: 'name', header: 'Video', primary: true, cell: (r) => r.name },
    {
      key: 'views',
      header: 'Views',
      numeric: true,
      cell: (r) => labeled(count(r.views), r.labels.views, col.views),
    },
    {
      key: 'clicks',
      header: 'Clicks',
      numeric: true,
      cell: (r) => labeled(count(r.clicks), r.labels.clicks, col.clicks),
    },
    {
      key: 'sessions',
      header: 'Sessions',
      numeric: true,
      cell: (r) => labeled(count(r.sessions), r.labels.sessions, col.sessions),
    },
    {
      key: 'starts',
      header: 'Starts',
      numeric: true,
      cell: (r) => labeled(count(r.starts), r.labels.starts, col.starts),
    },
    {
      key: 'paid',
      header: 'Paid',
      numeric: true,
      cell: (r) => labeled(count(r.paid), r.labels.paid, col.paid),
    },
    {
      key: 'refunds',
      header: 'Refunds',
      numeric: true,
      cell: (r) => labeled(count(r.refunds), r.labels.refunds, col.refunds),
    },
    {
      key: 'conv',
      header: 'Paid / session',
      numeric: true,
      cell: (r) => labeled(r.conversion === null ? null : percentText(r.conversion, 2), r.labels.paid, col.paid),
    },
  ];
  const rows: DisplayRow[] = f.rows.map((r) => ({
    key: r.creativeId,
    name: (
      <span>
        <span className="num">{r.code}</span> <span className="font-normal text-slate">· {ANGLE_WORD[r.angle]}</span>
      </span>
    ),
    ...r,
  }));
  const t = f.total;
  const legend: [string, ColumnEvidence][] = [
    ['Views (platform aggregate)', col.views],
    ['Clicks', col.clicks],
    ['Sessions', col.sessions],
    ['Starts', col.starts],
    ['Paid and paid / session', col.paid],
    ['Refunds', col.refunds],
  ];
  return (
    <Card title="Funnel per video" eyebrow={formatPeriod(f.period)} padded={false}>
      <DataTable
        caption="Views, clicks, sessions, checkout starts, paid orders and refunds per video"
        mobile="scroll"
        minWidth="44rem"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.key}
        footer={rows.length > 0 ? [{ key: 'total', name: 'Tracked total', ...t }] : undefined}
        empty={
          <EmptyState variant="plain" icon="chart" title="No video activity this month">
            Rows appear once a video has views, clicks, orders or production costs in the month.
          </EmptyState>
        }
      />
      <div className="space-y-2 border-t border-line px-4 py-3 text-sm leading-5 text-slate sm:px-5">
        <EvidenceLegend items={legend} />
        {f.notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
      </div>
      {f.clicksVsSessionsNote ? (
        <div className="px-4 pb-4 sm:px-5">
          <Callout tone="info" title="Clicks exceed sessions">
            {f.clicksVsSessionsNote}
          </Callout>
        </div>
      ) : null}
    </Card>
  );
}

const STEP_CHIP: Record<StepReading['state'], { tone: ChipTone; text: string }> = {
  ok: { tone: 'done', text: 'OK' },
  weak: { tone: 'held', text: 'CHECK FIRST' },
  too_few: { tone: 'neutral', text: 'TOO FEW' },
  unknown: { tone: 'neutral', text: 'NOT MEASURED' },
  not_observed: { tone: 'neutral', text: 'NOT OBSERVED' },
};

function Decision({ rec }: { rec: Recommendation }) {
  const steps: Column<StepReading>[] = [
    {
      key: 'obs',
      header: 'Observation',
      primary: true,
      cell: (s) => s.observation,
    },
    {
      key: 'reading',
      header: 'Reading',
      cell: (s) => (s.rate === null ? null : `${percentText(s.rate, 2)} ${s.ratioLabel}`),
      long: true,
    },
    {
      key: 'state',
      header: 'State',
      cell: (s) => <Chip tone={STEP_CHIP[s.state].tone}>{STEP_CHIP[s.state].text}</Chip>,
    },
    {
      key: 'check',
      header: 'First check',
      long: true,
      cell: (s) => s.firstCheck,
    },
    {
      key: 'next',
      header: 'Permitted next test',
      long: true,
      cell: (s) => s.nextTest,
    },
  ];
  const r = rec.readings;
  return (
    <div className="space-y-4">
      <DarkPanel eyebrow="Decision for next week" title={rec.title}>
        <div className="space-y-3 text-[0.9375rem] leading-6">
          <p>{rec.body}</p>
          <p>
            <span className="eyebrow mr-2 text-mint">How sure</span>
            {rec.uncertainty}
          </p>
          <p>
            <span className="eyebrow mr-2 text-mint">Next step</span>
            {rec.nextStep}
          </p>
          <EvidenceLabel kind={rec.evidence} onDark explain />
        </div>
        <dl className="mt-4 space-y-2 border-t border-white/15 pt-3">
          {rec.questions.map((q) => (
            <div key={q.question}>
              <dt className="eyebrow text-lavender">{q.question}</dt>
              <dd className="text-[0.9375rem] leading-6">{q.answer}</dd>
            </div>
          ))}
        </dl>
      </DarkPanel>
      {rec.status === 'disabled' ? (
        <Callout
          tone="held"
          title="Sales-based recommendations are off"
          action={
            <LinkButton href="/app/orders" variant="secondary" size="sm">
              Check orders
            </LinkButton>
          }
        >
          {rec.disabledReason}
        </Callout>
      ) : null}
      <Card title="Find the earliest broken step" eyebrow="Tracked total" padded={false}>
        <DataTable caption="Funnel steps, from views to margin" columns={steps} rows={rec.diagnosis.steps} rowKey={(s) => s.key} />
        <p className="border-t border-line px-4 py-3 text-sm leading-5 text-slate sm:px-5">
          Thresholds are the pilot’s working values. Fix the earliest step that needs a check before changing anything after it.
        </p>
      </Card>
      <Card title="Readings on one cohort" eyebrow="Same eligible cohort throughout">
        {r ? (
          <KeyValueRows
            rows={[
              {
                label: 'Revenue per session',
                value:
                  r.revenuePerSessionMinor === null ? null : (
                    <>
                      <Money minor={roundMinor(r.revenuePerSessionMinor)} currency={r.currency} /> <EvidenceLabel kind="observed" className="ml-2" />
                    </>
                  ),
                hint: `${r.linkedOrders} linked orders, gross ${formatMoney(r.grossMinor, r.currency)}, over ${r.sessions?.toLocaleString('en-US') ?? '—'} sessions`,
              },
              {
                label: 'Revenue per visitor',
                value:
                  r.revenuePerVisitorMinor === null ? null : (
                    <>
                      <Money minor={roundMinor(r.revenuePerVisitorMinor)} currency={r.currency} /> <EvidenceLabel kind="observed" className="ml-2" />
                    </>
                  ),
                hint: `${r.visitors?.toLocaleString('en-US') ?? '—'} distinct measured visitors (counted per video)`,
              },
              {
                label: 'Checkout abandonment',
                value:
                  r.abandonment === null ? null : (
                    <>
                      {percentText(r.abandonment)} <EvidenceLabel kind="observed" className="ml-2" />
                    </>
                  ),
                hint: r.starts === null ? 'Checkout starts are not measured.' : `${r.starts} starts, ${r.startsWithoutPurchase} without a purchase`,
              },
              { label: 'Cohort', value: r.cohort },
            ]}
          />
        ) : (
          <p className="text-[0.9375rem] leading-6 text-slate">{rec.status === 'disabled' ? 'Not shown while purchases cannot be observed.' : 'No linked orders this month.'}</p>
        )}
      </Card>
    </div>
  );
}

/** Revenue dashboard (REQUIREMENTS M1–M5, X1, X3, K2). */
export default async function RevenuePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const { period, current } = await periodParam(ctx, await searchParams);
  const dash = await dashboard(ctx, { period });
  const rec = await recommendation(ctx, { period });

  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Revenue"
        description="What each sale earned after the costs the studio knows about. Missing figures stay blank."
        actions={<PeriodNav basePath="/app/revenue" period={period} current={current} />}
      />
      <div className="space-y-6">
        {!dash.feed.salesRecommendationsAllowed && dash.feed.status !== 'missing' ? (
          <Callout tone="warning" title="The order feed needs a check">
            {dash.feed.reason}
          </Callout>
        ) : null}
        {dash.testOrders > 0 ? (
          <Callout
            tone="info"
            title={`${dash.testOrders} test payment${dash.testOrders === 1 ? '' : 's'} not counted`}
            action={
              <LinkButton href="/app/orders" variant="secondary">
                See orders and their sources
              </LinkButton>
            }
          >
            A test payment moves no money, so it is left out of every figure here. Orders lists it with the link it came from.
          </Callout>
        ) : null}
        {dash.currencies.map((c) => (
          <section key={c.currency} aria-label={`Figures in ${c.currency}`} className="space-y-4">
            {dash.currencies.length > 1 ? <h2 className="text-lg font-semibold text-ink">{c.currency}</h2> : null}
            <Tiles c={c} />
            <div className="grid gap-4 lg:grid-cols-2">
              <Approaches c={c} />
              <Excludes c={c} />
            </div>
          </section>
        ))}
        <p className="text-sm leading-5 text-slate">{dash.note} Amounts in different currencies are never added together.</p>
        <Conversion conversion={dash.conversion} />
        <Funnel dash={dash} />
        <Decision rec={rec} />
      </div>
    </>
  );
}
