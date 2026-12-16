import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Pages' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function LandingPagesPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Pages"
        description="Landing pages hosted by the studio, with every version kept."
      />
      <EmptyState icon="page" title="Your landing pages will appear here">
        Each page will show its published version, drafts waiting for approval, the claims it relies on, and its sessions and checkout starts where measurement is permitted.
      </EmptyState>
    </>
  );
}
