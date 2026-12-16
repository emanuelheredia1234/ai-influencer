import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Ideas' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function IdeasPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Workspace"
        title="Ideas"
        description="For when there is no product yet: test demand with a sample before building."
      />
      <EmptyState icon="bulb" title="Your product ideas will appear here">
        Request themes grouped by the task people are trying to finish, concept cards marked unvalidated until they are tested, private samples, and demand signals: sample opens, sign-ups and requests for the full product, each counted separately.
      </EmptyState>
    </>
  );
}
