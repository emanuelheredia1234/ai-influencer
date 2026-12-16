import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, LinkButton, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Campaigns' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function CampaignsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Campaigns"
        description="A campaign pairs one offer version with one presenter version and one primary outcome."
        actions={
          <LinkButton href="/app/campaigns/new" icon="plus">
            New campaign
          </LinkButton>
        }
      />
      <EmptyState icon="megaphone" title="Your campaigns will appear here">
        Each one will show its plan, creatives, scripts, renders and what it has cost so far. A campaign starts as a preview: nothing is published or charged until you approve it.
      </EmptyState>
    </>
  );
}
