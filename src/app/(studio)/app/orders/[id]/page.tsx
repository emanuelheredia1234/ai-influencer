import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Order' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  await getPageCtx();
  const { id } = await params;
  return (
    <>
      <PageHeader
        back={{ href: '/app/orders', label: 'Orders' }}
        eyebrow="Order"
        title="Order"
      />
      <EmptyState icon="receipt" title="This order’s history will appear here">
        Every step in order: checkout started, payment events (including repeats that were ignored), the entitlement, delivery, refunds by refund ID, and the attribution decision.
        <span className="num mt-2 block text-sm">
          Order ID: {id}
        </span>
      </EmptyState>
    </>
  );
}
