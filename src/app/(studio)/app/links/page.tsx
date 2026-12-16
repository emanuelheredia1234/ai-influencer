import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Links' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function LinksPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Links"
        description="Tracked links. Each clickable placement gets its own /go/ address, so its clicks are counted on their own."
      />
      <EmptyState icon="link" title="Your tracked links will appear here">
        For each link: its /go/ address, the verified destination, the placement, its UTM tags and click counts with previews and bots filtered out. Links carry opaque IDs only, never personal data.
      </EmptyState>
    </>
  );
}
