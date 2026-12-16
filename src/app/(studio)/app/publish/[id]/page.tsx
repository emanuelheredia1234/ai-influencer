import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Publication' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function PublicationPage({ params }: { params: Promise<{ id: string }> }) {
  await getPageCtx();
  const { id } = await params;
  return (
    <>
      <PageHeader
        back={{ href: '/app/publish', label: 'Publish' }}
        eyebrow="Publication"
        title="Publication"
      />
      <EmptyState icon="send" title="This publication will appear here">
        The approved version, the platform reference once it is posted, and the reconciliation trail if a provider call timed out before it answered.
        <span className="num mt-2 block text-sm">
          Publication ID: {id}
        </span>
      </EmptyState>
    </>
  );
}
