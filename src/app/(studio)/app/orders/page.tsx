import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { Card, DataTable, EmptyState, PageHeader, type Column } from '@/ui';

export const metadata: Metadata = { title: 'Orders' };

/** The shape of a row once the commerce domain fills this page in. */
interface OrderRow {
  id: string;
}

const columns: Column<OrderRow>[] = [
  { key: 'order', header: 'Order', primary: true, cell: (row) => row.id },
  { key: 'placed', header: 'Placed', cell: () => null },
  { key: 'status', header: 'Status', cell: () => null },
  { key: 'amount', header: 'Amount', numeric: true, cell: () => null },
  { key: 'refunded', header: 'Refunded', numeric: true, cell: () => null },
  { key: 'source', header: 'Source', cell: () => null },
];

/** Placeholder: the commerce domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function OrdersPage() {
  await getPageCtx();
  const rows: OrderRow[] = [];
  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Orders"
        description="The order ledger. Every paid order is listed, whether or not its source is known."
      />
      <Card padded={false}>
        <DataTable
          caption="Orders"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          empty={
            <EmptyState variant="plain" icon="receipt" title="Orders will appear here">
              Each row will show the order reference, when it was paid, its status, the amount, refunds, and the link that earned the
              credit, or why the source is unknown. Open an order to inspect its event history.
            </EmptyState>
          }
        />
      </Card>
    </>
  );
}
