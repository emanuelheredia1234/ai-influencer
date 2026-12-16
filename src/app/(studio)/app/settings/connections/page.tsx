import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Connections' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function ConnectionsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        back={{ href: '/app/settings', label: 'Settings' }}
        title="Connections"
        description="The outside services this workspace uses, and whether each one is real or simulated."
      />
      <EmptyState icon="link" title="Connections will appear here">
        For the model, video, payment, publishing and email providers: whether each is live, on test credentials or simulated, and where to enter its key. Also the database’s row-level security mode and where the app secret comes from.
      </EmptyState>
    </>
  );
}
