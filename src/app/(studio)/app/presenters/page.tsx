import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Presenters' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function PresentersPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Presenters"
        description="Fictional AI hosts. Each one has a versioned character profile and is approved before it appears in a render."
      />
      <EmptyState icon="user" title="Your presenters will appear here">
        Each presenter will list its character revisions: appearance, voice and style, source material and the continuity check. A new likeness or voice needs a fresh rights review before it can be approved.
      </EmptyState>
    </>
  );
}
