import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Activity' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function ActivityPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Workspace"
        title="Activity"
        description="What the studio and the people in this workspace did, in order."
      />
      <EmptyState icon="activity" title="The activity log will appear here">
        Every state change with who or what made it: a person, the studio, the AI or a provider event. Entries about an order can be filtered by that order, to trace one purchase from click to refund.
      </EmptyState>
    </>
  );
}
