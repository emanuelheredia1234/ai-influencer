import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Portfolio' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function PortfolioPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Money"
        title="Portfolio"
        description="Several offers side by side."
      />
      <EmptyState icon="grid" title="The portfolio will appear here">
        Products, campaigns and channels compared by their chosen outcome, and presenters compared after production cost. Different currencies and goal types stay separate, and shared costs are counted once.
      </EmptyState>
    </>
  );
}
