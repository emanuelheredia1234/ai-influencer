import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, LinkButton, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Publish' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function PublishPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Publish"
        description="Release packages and where they went. Direct publishing is switched on per account, only after a test proves access."
        actions={
          <LinkButton href="/app/publish/accounts" variant="secondary">
            Accounts
          </LinkButton>
        }
      />
      <EmptyState icon="send" title="Your publications will appear here">
        Each one will show the post text, media, account, link, scheduled time and disclosure it was approved with, and whether it is exported, scheduled, published or verified. Any material edit expires the approval.
      </EmptyState>
    </>
  );
}
