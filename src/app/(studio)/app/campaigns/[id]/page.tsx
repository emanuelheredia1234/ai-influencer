import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Campaign' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  await getPageCtx();
  const { id } = await params;
  return (
    <>
      <PageHeader
        back={{ href: '/app/campaigns', label: 'Campaigns' }}
        eyebrow="Campaign"
        title="Campaign"
      />
      <EmptyState icon="megaphone" title="This campaign will appear here">
        Its plan with a cost ceiling and a stop date, the creatives and their angles, script revisions with storyboards, renders, the quality checklist, the export package, and every approval bound to the version it was given for.
        <span className="num mt-2 block text-sm">
          Campaign ID: {id}
        </span>
      </EmptyState>
    </>
  );
}
