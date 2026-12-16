import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listCampaigns, type CampaignSummary } from '@/server/creative';
import { Card, DataTable, EmptyState, EvidenceLabel, LinkButton, Money, PageHeader, StatusChip, Timestamp, type Column } from '@/ui';
import { OUTCOME_LABEL } from './_lib';

export const metadata: Metadata = { title: 'Campaigns' };

export default async function CampaignsPage() {
  const ctx = await getPageCtx();
  const campaigns = await listCampaigns(ctx);
  const tz = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';

  const columns: Column<CampaignSummary>[] = [
    {
      key: 'name',
      header: 'Campaign',
      primary: true,
      cell: (c) => (
        <Link href={`/app/campaigns/${c.id}`} className="text-violet underline-offset-2 hover:underline">
          <span className="num mr-1.5">{c.code}</span>
          {c.name}
        </Link>
      ),
    },
    { key: 'status', header: 'Status', cell: (c) => <StatusChip status={c.status} /> },
    { key: 'product', header: 'Product', cell: (c) => c.productName },
    {
      key: 'presenter',
      header: 'Presenter',
      cell: (c) => (c.presenterName ? `${c.presenterName} · rev ${String(c.presenterRevisionNo ?? 1).padStart(2, '0')}` : null),
    },
    { key: 'goal', header: 'Goal', cell: (c) => OUTCOME_LABEL[c.primaryOutcome] },
    { key: 'videos', header: 'Videos', numeric: true, cell: (c) => c.creativeCount },
    {
      key: 'cost',
      header: 'Production cost',
      numeric: true,
      cell: (c) => (
        <span className="inline-flex items-center gap-1.5">
          <Money minor={c.productionCostMinor} currency={c.currency} />
          {c.productionCostMinor !== null ? <EvidenceLabel kind="modeled" /> : null}
        </span>
      ),
    },
    { key: 'created', header: 'Created', cell: (c) => <Timestamp at={c.createdAt} timeZone={tz} mode="date" /> },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Campaigns"
        description="A campaign pairs one offer version with one presenter version and one primary outcome. Nothing is published or charged until you approve it."
        actions={
          canEdit ? (
            <LinkButton href="/app/campaigns/new" icon="plus">
              New campaign
            </LinkButton>
          ) : null
        }
      />
      <Card padded={false}>
        <DataTable
          caption="Campaigns"
          columns={columns}
          rows={campaigns}
          rowKey={(c) => c.id}
          empty={
            <EmptyState variant="plain" icon="megaphone" title="No campaigns yet">
              Start from a product with an approved offer: the studio drafts a product tour and a worked example for you to review.
            </EmptyState>
          }
        />
      </Card>
    </>
  );
}
