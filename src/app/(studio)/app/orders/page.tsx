import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatPeriod } from '@/lib/time';
import { listOrders, orderFeedHealth, salesSummary, type OrderFilters, type OrderListRow } from '@/server/commerce';
import { currentPeriod } from '@/server/measurement';
import {
  Callout,
  Card,
  DataTable,
  EmptyState,
  EvidenceLabel,
  LinkButton,
  Money,
  PageHeader,
  Pagination,
  StatTiles,
  StatusChip,
  Tabs,
  Timestamp,
  type Column,
} from '@/ui';

export const metadata: Metadata = { title: 'Orders' };

const PAGE_SIZE = 50;

const VIEWS: { key: string; label: string; filters: OrderFilters }[] = [
  { key: 'all', label: 'All', filters: {} },
  { key: 'paid', label: 'Paid', filters: { status: 'paid' } },
  { key: 'waiting', label: 'Waiting', filters: { status: 'awaiting_payment' } },
  { key: 'failed', label: 'Declined', filters: { status: 'failed' } },
  { key: 'refunded', label: 'Refunded', filters: { refunded: true } },
  { key: 'unlinked', label: 'Source unknown', filters: { source: 'unlinked' } },
];

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The order ledger (REQUIREMENTS O1–O7, A2, G3): every order, linked or not. */
export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const params = await searchParams;
  const tz = ctx.workspace.settings.timezone;
  const view = VIEWS.find((v) => v.key === first(params.view)) ?? VIEWS[0]!;
  const offset = Math.min(Math.max(0, Number.parseInt(first(params.offset) ?? '0', 10) || 0), 100_000);
  const q = first(params.q)?.trim().slice(0, 40) || undefined;
  const period = await currentPeriod(ctx);

  const [orders, summary, feed] = await Promise.all([
    listOrders(ctx, { ...view.filters, q, limit: PAGE_SIZE, offset }),
    salesSummary(ctx, { period }),
    orderFeedHealth(ctx),
  ]);

  const hrefFor = (key: string, extra: Record<string, string | number | undefined> = {}) => {
    const search = new URLSearchParams();
    if (key !== 'all') search.set('view', key);
    if (q) search.set('q', q);
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) search.set(k, String(v));
    const s = search.toString();
    return `/app/orders${s ? `?${s}` : ''}`;
  };

  const columns: Column<OrderListRow>[] = [
    {
      key: 'order',
      header: 'Order',
      primary: true,
      cell: (o) => (
        <Link href={`/app/orders/${o.id}`} className="num font-semibold text-violet underline-offset-2 hover:underline">
          {o.number}
        </Link>
      ),
    },
    { key: 'status', header: 'Status', cell: (o) => <StatusChip status={o.status} /> },
    { key: 'amount', header: 'Amount', numeric: true, cell: (o) => <Money minor={o.amountMinor} currency={o.currency} /> },
    {
      key: 'refunded',
      header: 'Refunded',
      numeric: true,
      cell: (o) => (o.refundedMinor > 0 ? <Money minor={-o.refundedMinor} currency={o.currency} /> : null),
    },
    { key: 'paid', header: 'Paid', cell: (o) => (o.paidAt ? <Timestamp at={o.paidAt} timeZone={tz} /> : null) },
    {
      key: 'source',
      header: 'Source',
      long: true,
      cell: (o) =>
        o.source.status === 'linked' ? (
          <span>
            Link <span className="num">{o.source.linkCode ?? o.source.linkId}</span>
            {o.source.creditKind === 'profile' ? ' (profile)' : ''} <EvidenceLabel kind={o.source.label} />
          </span>
        ) : o.source.status === 'unlinked' ? (
          <span className="text-slate">
            Unknown <EvidenceLabel kind="unknown" />
          </span>
        ) : null,
    },
    { key: 'product', header: 'Product', cell: (o) => o.productName },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Orders"
        description="Every order from the owned checkout, with or without a known source. Open one to inspect its event history."
        actions={
          <LinkButton href="/app/orders/feed" variant="secondary" icon="upload">
            Seller reports
          </LinkButton>
        }
      />
      <div className="space-y-4">
        {feed.status !== 'ok' ? (
          <Callout tone={feed.status === 'missing' ? 'info' : 'held'} title={feed.status === 'missing' ? 'No order feed yet' : 'The order feed needs a look'}>
            {feed.reason}
          </Callout>
        ) : null}

        <section aria-label={`${formatPeriod(period)} so far`}>
          <h2 className="eyebrow mb-2 text-slate">{formatPeriod(period)} so far</h2>
          <StatTiles
            tiles={[
              {
                label: 'Paid orders',
                value: summary.paidOrders,
                hint:
                  summary.testOrders > 0
                    ? `${summary.testOrders} test payment${summary.testOrders === 1 ? '' : 's'} not counted`
                    : summary.paidOrders > 0
                      ? `${summary.linkedOrders} of ${summary.paidOrders} linked to a source`
                      : undefined,
                evidence: summary.evidence.paidOrders,
                tone: 'dark',
              },
              { label: 'Gross sales', value: <Money minor={summary.grossMinor} currency={summary.currency} />, evidence: summary.evidence.grossMinor },
              {
                label: 'Refunded',
                value: <Money minor={summary.refundedMinor} currency={summary.currency} />,
                hint: summary.fullRefunds > 0 ? `${summary.fullRefunds} full refund${summary.fullRefunds === 1 ? '' : 's'}` : undefined,
                evidence: summary.evidence.refundedMinor,
              },
              {
                label: 'Processing fees',
                value: summary.paidOrders > 0 ? <Money minor={summary.feesMinor} currency={summary.currency} /> : null,
                evidence: summary.paidOrders > 0 ? summary.evidence.feesMinor : 'unknown',
              },
            ]}
          />
        </section>

        <Tabs label="Order views" current={hrefFor(view.key)} items={VIEWS.map((v) => ({ href: hrefFor(v.key), label: v.label }))} />

        <form method="get" action="/app/orders" className="flex flex-col gap-2 sm:flex-row sm:items-end" role="search">
          {view.key !== 'all' ? <input type="hidden" name="view" value={view.key} /> : null}
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium text-ink">
            Find an order number
            <input
              name="q"
              defaultValue={q ?? ''}
              placeholder="MM-001"
              maxLength={40}
              className="h-11 rounded-lg border border-line bg-white px-3 text-[0.9375rem] text-ink"
              autoCapitalize="characters"
              spellCheck={false}
            />
          </label>
          <button type="submit" className="h-11 rounded-lg border border-line bg-white px-4 text-sm font-semibold text-ink hover:bg-mist">
            Search
          </button>
        </form>

        <Card padded={false}>
          <DataTable
            caption="Orders"
            columns={columns}
            rows={orders}
            rowKey={(o) => o.id}
            empty={
              <EmptyState variant="plain" icon="receipt" title={offset > 0 ? 'No more orders' : 'No orders here yet'}>
                {view.key === 'all' && !q
                  ? 'Orders appear when a buyer starts checkout on one of your pages. Paid orders stay listed whether or not their source is known.'
                  : 'No order matches this view.'}
              </EmptyState>
            }
          />
          <Pagination shown={orders.length} noun="orders" nextHref={orders.length === PAGE_SIZE ? hrefFor(view.key, { offset: offset + PAGE_SIZE }) : null} />
        </Card>
      </div>
    </>
  );
}
