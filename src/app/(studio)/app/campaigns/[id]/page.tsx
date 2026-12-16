import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { getCampaign } from '@/server/creative';
import { Callout, PageHeader, StatusChip, Tabs } from '@/ui';
import { CAMPAIGN_TABS, TAB_LABEL, tabHref, tabOf } from '../_lib';
import { CreativesTab } from './creatives-tab';
import { ExportsTab } from './exports-tab';
import { OverviewTab } from './overview-tab';
import { RendersTab } from './renders-tab';
import { ScriptsTab } from './scripts-tab';

export const metadata: Metadata = { title: 'Campaign' };

export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getPageCtx();
  const { id } = await params;
  const query = await searchParams;
  const campaign = await getCampaign(ctx, id);
  if (!campaign) notFound();
  const tab = tabOf(query.tab);
  const wanted = typeof query.creative === 'string' ? query.creative : null;
  const creative = campaign.creatives.find((c) => c.id === wanted) ?? campaign.creatives[0] ?? null;

  return (
    <>
      <PageHeader
        back={{ href: '/app/campaigns', label: 'Campaigns' }}
        eyebrow={`Campaign ${campaign.code}`}
        title={campaign.name}
        chip={<StatusChip status={campaign.status} />}
        description={`${campaign.productName ?? 'Product'} with ${campaign.presenterName ?? 'no presenter yet'}. ${campaign.creatives.length} ${campaign.creatives.length === 1 ? 'video' : 'videos'}.`}
      />
      {query.created ? (
        <Callout tone="success" title="Campaign preview started" className="mb-4">
          The studio is drafting a product tour and a worked example. Review each storyboard before paying for a render.
        </Callout>
      ) : null}
      <Tabs
        label="Campaign sections"
        current={tabHref(campaign.id, tab, tab === 'overview' || tab === 'creatives' ? null : creative?.id)}
        items={CAMPAIGN_TABS.map((key) => ({
          href: tabHref(campaign.id, key, key === 'overview' || key === 'creatives' ? null : creative?.id),
          label: TAB_LABEL[key],
          ...(key === 'creatives' ? { count: campaign.creatives.length } : {}),
        }))}
      />
      {tab === 'overview' ? <OverviewTab ctx={ctx} campaign={campaign} /> : null}
      {tab === 'creatives' ? <CreativesTab ctx={ctx} campaign={campaign} /> : null}
      {tab === 'scripts' ? <ScriptsTab ctx={ctx} campaign={campaign} creative={creative} /> : null}
      {tab === 'renders' ? <RendersTab ctx={ctx} campaign={campaign} creative={creative} /> : null}
      {tab === 'exports' ? <ExportsTab ctx={ctx} campaign={campaign} creative={creative} /> : null}
    </>
  );
}
