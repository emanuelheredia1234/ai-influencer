import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Revenue' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function RevenuePage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Revenue"
        description="What each sale earned after the costs the studio knows about."
      />
      <EmptyState icon="chart" title="The revenue dashboard will appear here">
        Headline figures (contribution after listed costs, paid orders, full refunds, share of orders linked to a source), the funnel per creative from views to refunds, contribution per approach, and what the chart leaves out so the numbers reconcile. Every figure will carry an evidence label; missing ones stay blank.
      </EmptyState>
    </>
  );
}
