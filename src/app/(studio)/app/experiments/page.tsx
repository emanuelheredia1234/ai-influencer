import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Experiments' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function ExperimentsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Experiments"
        description="Page tests with a stopping rule that is set before launch."
      />
      <EmptyState icon="flask" title="Your experiments will appear here">
        Each test will show its two variants, exposure, paid conversion with its uncertainty, refunds and page errors, the decision, and the version to roll back to. An inconclusive test keeps the original.
      </EmptyState>
    </>
  );
}
