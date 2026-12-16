import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Budget' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function BudgetPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Budget"
        description="The monthly operating limit and what is committed against it."
      />
      <EmptyState icon="wallet" title="The budget will appear here">
        The limit for the month, fixed tools, reservations for work in progress, actual spend and what is left; the monthly ledger; and break-even. A job that costs money reserves its maximum cost before it starts, and a month has no budget until the owner approves one.
      </EmptyState>
    </>
  );
}
