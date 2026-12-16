import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney } from '@/lib/money';
import { percentText, portfolio, presenterComparison, type MoneyLine, type PortfolioCampaign, type PresenterRow } from '@/server/measurement';
import { Callout, Card, DataTable, EmptyState, EvidenceLabel, Money, PageHeader, StatusChip, type Column } from '@/ui';
import { EvidenceLegend, EvidenceText, columnEvidence, labeled, type ColumnEvidence } from '../revenue/_parts/evidence';
import { PeriodNav, periodParam } from '../revenue/_parts/period';

export const metadata: Metadata = { title: 'Portfolio' };

function count(value: number | null): ReactNode {
  return value === null ? null : value.toLocaleString('en-US');
}

/**
 * Amounts per currency, one per line; never summed across currencies. Each amount carries its
 * evidence as a visible word (plain text: safe inside tables).
 */
function MoneyLines({ lines, pick, align = 'end' }: { lines: MoneyLine[]; pick: (m: MoneyLine) => number; align?: 'start' | 'end' }) {
  if (lines.length === 0) return null;
  return (
    <span className={align === 'end' ? 'inline-flex flex-col items-end' : 'inline-flex flex-col items-start'}>
      {lines.map((m) => (
        <span key={m.currency} className="whitespace-nowrap">
          <Money minor={pick(m)} currency={m.currency} />
          <EvidenceText kind={m.evidence} />
        </span>
      ))}
    </span>
  );
}

const campaignColumns: Column<PortfolioCampaign>[] = [
  {
    key: 'name',
    header: 'Campaign',
    primary: true,
    cell: (c) => (
      <span>
        <span className="num">{c.code}</span> <span className="font-normal">{c.name}</span>
      </span>
    ),
  },
  {
    key: 'status',
    header: 'Status',
    cell: (c) => <StatusChip status={c.status} />,
  },
  {
    key: 'outcome',
    header: 'Outcome',
    cell: (c) => (
      <span>
        {c.outcomeLabel}: <span className="num">{c.outcomeValue === null ? '—' : c.outcomeValue.toLocaleString('en-US')}</span>{' '}
        <EvidenceLabel kind={c.outcomeEvidence} className="ml-1" />
      </span>
    ),
  },
  {
    key: 'revenue',
    header: 'Revenue',
    numeric: true,
    cell: (c) => (c.money.length > 0 ? <MoneyLines lines={c.money} pick={(m) => m.revenueMinor} /> : null),
  },
  {
    key: 'costs',
    header: 'Costs',
    numeric: true,
    cell: (c) => (c.money.length > 0 ? <MoneyLines lines={c.money} pick={(m) => -m.costsMinor} /> : null),
  },
  {
    key: 'net',
    header: 'Net',
    numeric: true,
    cell: (c) => (c.money.length > 0 ? <MoneyLines lines={c.money} pick={(m) => m.netMinor} /> : null),
  },
];

interface PresenterEvidence {
  views: ColumnEvidence;
  clicks: ColumnEvidence;
  orders: ColumnEvidence;
  /** Per currency: media cost and contribution. */
  money: Map<string, ColumnEvidence>;
}

function presenterEvidence(rows: PresenterRow[], currencies: string[]): PresenterEvidence {
  return {
    views: columnEvidence(rows.filter((r) => r.views !== null).map((r) => r.labels.views)),
    clicks: columnEvidence(rows.filter((r) => r.clicks !== null).map((r) => r.labels.clicks)),
    orders: columnEvidence(rows.filter((r) => r.orders !== null).map((r) => r.labels.orders)),
    money: new Map(currencies.map((c) => [c, columnEvidence(rows.flatMap((r) => r.money.filter((m) => m.currency === c).map((m) => m.evidence)))])),
  };
}

/**
 * One table: counts once per presenter (they are not money), then media cost and contribution
 * for each currency in its own columns, so nothing is repeated or summed across currencies.
 */
function presenterColumns(currencies: string[], ev: PresenterEvidence): Column<PresenterRow>[] {
  const suffix = (currency: string) => (currencies.length > 1 ? ` (${currency})` : '');
  const moneyColumns = currencies.flatMap((currency): Column<PresenterRow>[] => {
    const cell = (r: PresenterRow, pick: (m: PresenterRow['money'][number]) => number) => {
      const m = r.money.find((x) => x.currency === currency);
      return m ? labeled(<Money minor={pick(m)} currency={currency} />, m.evidence, ev.money.get(currency) ?? 'unknown') : null;
    };
    return [
      { key: `media-${currency}`, header: `Media cost${suffix(currency)}`, numeric: true, cell: (r) => cell(r, (m) => m.mediaCostMinor) },
      { key: `contrib-${currency}`, header: `Contribution${suffix(currency)}`, numeric: true, cell: (r) => cell(r, (m) => m.contributionMinor) },
    ];
  });
  const counts: Column<PresenterRow>[] = [
    {
      key: 'name',
      header: 'Presenter',
      primary: true,
      cell: (r) => (
        <span>
          {r.name}
          {r.version ? <span className="font-normal text-slate"> · {r.version}</span> : null}
        </span>
      ),
    },
    {
      key: 'videos',
      header: 'Videos',
      numeric: true,
      cell: (r) => r.creatives,
    },
    {
      key: 'views',
      header: 'Views',
      numeric: true,
      cell: (r) => labeled(count(r.views), r.labels.views, ev.views),
    },
    {
      key: 'clicks',
      header: 'Clicks',
      numeric: true,
      cell: (r) => labeled(count(r.clicks), r.labels.clicks, ev.clicks),
    },
    {
      key: 'orders',
      header: 'Orders',
      numeric: true,
      cell: (r) => labeled(count(r.orders), r.labels.orders, ev.orders),
    },
    {
      key: 'conv',
      header: 'Paid / session',
      numeric: true,
      cell: (r) => labeled(r.conversion === null ? null : percentText(r.conversion, 2), r.labels.orders, ev.orders),
    },
  ];
  return [...counts, ...moneyColumns];
}

/** Several offers side by side, and presenters compared after production cost (I1, L1, L5, L6, H1, H3). */
export default async function PortfolioPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const { period, current } = await periodParam(ctx, await searchParams);
  const view = await portfolio(ctx, { period });
  const presenters = await presenterComparison(ctx, { period });
  const currencies = [...new Set(presenters.rows.flatMap((r) => r.money.map((m) => m.currency)))];
  const presenterCurrencies = currencies.length > 0 ? currencies : [ctx.workspace.settings.currency.toUpperCase()];
  const presenterEv = presenterEvidence(presenters.rows, presenterCurrencies);

  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Portfolio"
        description="Products and campaigns by their chosen outcome, and presenters compared after production cost. Currencies and goal types stay separate."
        actions={<PeriodNav basePath="/app/portfolio" period={period} current={current} />}
      />
      <div className="space-y-6">
        {view.products.length === 0 ? (
          <EmptyState icon="grid" title="No products yet">
            Add a product to see its campaigns, costs and revenue here.
          </EmptyState>
        ) : (
          view.products.map((p) => (
            <Card key={p.id} title={p.name} eyebrow={p.mode === 'creation' ? 'Product creation' : 'Product promotion'} padded={false}>
              <DataTable
                caption={`Campaigns of ${p.name}`}
                columns={campaignColumns}
                rows={p.campaigns}
                rowKey={(c) => c.id}
                empty={<p className="px-4 py-3 text-[0.9375rem] text-slate sm:px-5">No campaign activity this month.</p>}
              />
              <dl className="grid gap-x-6 gap-y-2 border-t border-line px-4 py-3 text-sm leading-5 sm:grid-cols-3 sm:px-5">
                <div>
                  <dt className="eyebrow text-slate">Not credited to a campaign</dt>
                  <dd>{p.unassigned.length > 0 ? <MoneyLines lines={p.unassigned} pick={(m) => m.netMinor} align="start" /> : <span className="text-slate">—</span>}</dd>
                </div>
                <div>
                  <dt className="eyebrow text-slate">Product before common costs</dt>
                  <dd>{p.total.length > 0 ? <MoneyLines lines={p.total} pick={(m) => m.netMinor} align="start" /> : <span className="text-slate">—</span>}</dd>
                </div>
                <div>
                  <dt className="eyebrow text-slate">Share of common costs</dt>
                  <dd>
                    {p.commonShare.length > 0 ? (
                      p.commonShare.map((s) => (
                        <span key={s.currency} className="block">
                          <Money minor={s.amountMinor} currency={s.currency} />
                          <EvidenceText kind={s.evidence} />
                        </span>
                      ))
                    ) : (
                      <span className="text-slate">—</span>
                    )}
                  </dd>
                </div>
              </dl>
            </Card>
          ))
        )}

        <Card title="Common costs" eyebrow="Counted once for the workspace">
          {view.common.length > 0 ? (
            <ul className="space-y-1 text-[0.9375rem] leading-6">
              {view.common.map((c) => (
                <li key={c.currency}>
                  <Money minor={c.amountMinor} currency={c.currency} /> <EvidenceLabel kind={c.evidence} className="ml-1" />{' '}
                  <span className="text-slate">({c.items.join('; ')})</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[0.9375rem] leading-6 text-slate">No common costs this month.</p>
          )}
          <p className="mt-3 text-sm leading-5 text-slate">
            <span className="eyebrow mr-2">Allocation rule</span>
            {view.allocationRule}
          </p>
          {view.totals.length > 0 ? (
            <p className="mt-2 text-sm leading-5 text-slate">
              After listed costs:{' '}
              {view.totals.map((t, i) => (
                <span key={t.currency}>
                  {i > 0 ? ' · ' : ''}
                  {formatMoney(t.afterListedCostsMinor, t.currency)} <EvidenceLabel kind={t.evidence} className="ml-1" />
                </span>
              ))}{' '}
              (products plus common costs).
            </p>
          ) : null}
        </Card>

        <section aria-labelledby="presenters-heading" className="space-y-3">
          <h2 id="presenters-heading" className="text-lg font-semibold text-ink">
            Presenters compared
          </h2>
          {presenters.unevenAttribution ? (
            <Callout tone="warning" title="Orders are visible for some presenters only">
              Fix the missing order feed first, or read this as a traffic-only comparison.
            </Callout>
          ) : null}
          {presenters.leaders.map((l) =>
            !l.comparable ? (
              <Callout key={l.currency} tone="warning" title="Not comparable: no presenter leads">
                {l.leaderName} and {l.runnerUpName} ran {l.differences.join(' and ')}, so the {formatMoney(l.gapMinor, l.currency)} gap in
                contribution says nothing about the presenters. Compare them on the same script, offer, placement and length.
              </Callout>
            ) : (
              <Callout key={l.currency} tone={l.narrow ? 'warning' : 'info'} title={l.narrow ? 'The gap is too narrow to decide' : `${l.leaderName} leads`}>
                {l.leaderName} is ahead of {l.runnerUpName} by {formatMoney(l.gapMinor, l.currency)} in contribution.{' '}
                {l.narrow ? 'Run another comparison under matched conditions before moving spend.' : 'Check repeat performance and refunds before moving spend.'}
              </Callout>
            ),
          )}
          {presenters.rows.length > 0 ? (
            <Callout tone={presenters.decision.action === 'hold' ? 'held' : 'info'} title={presenters.decision.action === 'hold' ? 'Decision: hold' : 'Decision: comparable follow-up'}>
              {presenters.decision.budgetApproved ? (
                <>
                  Spent {formatMoney(presenters.decision.spentMinor, presenters.decision.currency)}, {formatMoney(presenters.decision.remainingMinor, presenters.decision.currency)}{' '}
                  remaining this month.{' '}
                </>
              ) : null}
              {presenters.decision.reason}
            </Callout>
          ) : null}
          <Card padded={false}>
            <DataTable
              caption="Presenters compared: views, clicks, orders, media cost and contribution per presenter version"
              mobile="scroll"
              minWidth={`${44 + 12 * (presenterCurrencies.length - 1)}rem`}
              columns={presenterColumns(presenterCurrencies, presenterEv)}
              rows={presenters.rows}
              rowKey={(r) => r.key}
              empty={
                <EmptyState variant="plain" icon="user" title="No presenter activity this month">
                  Rows appear when a presenter’s videos have views, clicks, orders or costs.
                </EmptyState>
              }
            />
            {presenters.rows.length > 0 ? (
              <div className="border-t border-line px-4 py-3 text-sm leading-5 text-slate sm:px-5">
                <EvidenceLegend
                  items={[
                    ['Views (platform aggregate)', presenterEv.views],
                    ['Clicks', presenterEv.clicks],
                    ['Orders and paid / session', presenterEv.orders],
                    ...presenterCurrencies.map((c): [string, ColumnEvidence] => [
                      `Media cost and contribution${presenterCurrencies.length > 1 ? ` (${c})` : ''}`,
                      presenterEv.money.get(c) ?? 'unknown',
                    ]),
                  ]}
                />
              </div>
            ) : null}
          </Card>
          <ul className="list-disc space-y-1 pl-5 text-sm leading-5 text-slate">
            {presenters.caveats.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
