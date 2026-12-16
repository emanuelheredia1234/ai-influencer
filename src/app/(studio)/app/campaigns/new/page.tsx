import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'New campaign' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function NewCampaignPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        back={{ href: '/app/campaigns', label: 'Campaigns' }}
        title="New campaign"
        description="Promote a product: choose the product, the goal, the destination, the presenter and the spending limit."
      />
      <EmptyState icon="megaphone" title="The campaign setup will appear here">
        It ends with “Build campaign preview”. That builds a preview only: no publication and no price change.
      </EmptyState>
    </>
  );
}
