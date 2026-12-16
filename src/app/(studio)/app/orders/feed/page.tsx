import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listCommerceProducts, orderFeedHealth, sellerFeedSummary, type FeedRecordSummary } from '@/server/commerce';
import {
  ActionForm,
  Callout,
  Card,
  DataTable,
  EvidenceLabel,
  FileField,
  KeyValueRows,
  Money,
  PageHeader,
  Select,
  SubmitButton,
  Timestamp,
  type Column,
} from '@/ui';
import { uploadSellerReportAction } from './actions';
import { UploadResult } from './upload-result';

export const metadata: Metadata = { title: 'Seller reports' };

/** Seller and affiliate reports (REQUIREMENTS O9, A2) and the health of the order feed (Q4). */
export default async function SellerReportsPage() {
  const ctx = await getPageCtx();
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const [summary, health, products] = await Promise.all([sellerFeedSummary(ctx), orderFeedHealth(ctx), listCommerceProducts(ctx)]);
  const names = new Map(products.map((p) => [p.id, p.name]));

  const columns: Column<FeedRecordSummary>[] = [
    { key: 'product', header: 'Product', primary: true, cell: (r) => names.get(r.productId) ?? r.productId },
    { key: 'pending', header: 'Pending', numeric: true, cell: (r) => <Money minor={r.pending.amountMinor} currency={r.currency} /> },
    { key: 'approved', header: 'Approved', numeric: true, cell: (r) => <Money minor={r.approved.amountMinor} currency={r.currency} /> },
    { key: 'reversed', header: 'Reversed', numeric: true, cell: (r) => <Money minor={r.reversed.amountMinor ? -r.reversed.amountMinor : 0} currency={r.currency} /> },
    { key: 'records', header: 'Records', numeric: true, cell: (r) => r.pending.count + r.approved.count + r.reversed.count },
    { key: 'unassigned', header: 'No link', numeric: true, cell: (r) => r.unassigned },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/orders', label: 'Orders' }}
        eyebrow="Money"
        title="Seller reports"
        description="Orders and commissions reported by a connected seller or affiliate network. Pending, approved and reversed stay separate; only approved commission counts as revenue, and reversals are kept."
      />
      <div className="space-y-4">
        <Card title="Order feed">
          <KeyValueRows
            rows={[
              {
                label: 'Status',
                value: (
                  <span>
                    {health.status === 'ok' ? 'Arriving' : health.status === 'quiet' ? 'Quiet' : health.status === 'failing' ? 'Failing' : 'Not connected yet'}{' '}
                    <EvidenceLabel kind={health.label} />
                  </span>
                ),
                hint: health.reason,
              },
              { label: 'Last payment event', value: health.lastEventAt ? <Timestamp at={health.lastEventAt} timeZone={tz} /> : null },
              { label: 'Last seller report', value: health.lastFeedImportAt ? <Timestamp at={health.lastFeedImportAt} timeZone={tz} /> : null },
              {
                label: 'Sales recommendations',
                value: health.salesRecommendationsAllowed ? 'On' : 'Suspended',
                hint: health.salesRecommendationsAllowed ? undefined : 'The studio does not optimize for sales it cannot observe.',
              },
            ]}
          />
        </Card>

        <Card title="Reported so far" padded={false}>
          <DataTable caption="Seller records by product" columns={columns} rows={summary} rowKey={(r) => `${r.productId}:${r.currency}`} mobile="scroll" empty="No seller report has been imported." />
        </Card>

        {isOwner ? (
          <Card title="Upload a report" eyebrow="Owner">
            {products.length === 0 ? (
              <Callout tone="info" title="Add a product first">
                A report belongs to one product.
              </Callout>
            ) : (
              <ActionForm action={uploadSellerReportAction} aria-label="Upload a seller report" resetOnSuccess>
                <Select name="productId" label="Product" options={products.map((p) => ({ value: p.id, label: p.name }))} defaultValue={products[0]?.id} />
                <FileField
                  name="report"
                  label="CSV report"
                  accept=".csv,text/csv"
                  hint="Columns: reference_id, status (pending, approved or reversed), amount, date, and optionally currency, kind (order or commission) and link_id. Other columns, such as customer names or emails, are ignored and never stored. At most 1 MB."
                />
                <UploadResult />
                <div>
                  <SubmitButton icon="upload" pendingLabel="Importing…">
                    Import report
                  </SubmitButton>
                </div>
              </ActionForm>
            )}
          </Card>
        ) : (
          <Callout tone="info" title="Only an owner can import reports">
            Reports change recognized revenue, so an owner imports them.
          </Callout>
        )}
      </div>
    </>
  );
}
