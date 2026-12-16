import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Publishing accounts' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function PublishAccountsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        back={{ href: '/app/publish', label: 'Publish' }}
        title="Publishing accounts"
        description="The social accounts this workspace may post to."
      />
      <EmptyState icon="shield" title="Connected accounts will appear here">
        For each account: the channel, what the last access test proved (the permitted action, visibility, disclosures and the returned status) and whether direct publishing is on. Until a test passes, the studio prepares an export for you to post yourself.
      </EmptyState>
    </>
  );
}
