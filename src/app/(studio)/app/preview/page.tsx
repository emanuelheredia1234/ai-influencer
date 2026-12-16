import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listPreviewRuns, type PreviewRunView } from '@/server/operations';
import { Card, DataTable, EmptyState, LinkButton, PageHeader, StatusChip, Timestamp, type Column } from '@/ui';

export const metadata: Metadata = { title: 'Campaign previews' };

/** Recent "Build campaign preview" runs. */
export default async function PreviewsPage() {
  const ctx = await getPageCtx();
  const runs = await listPreviewRuns(ctx, { limit: 50 });
  const timeZone = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const columns: Column<PreviewRunView>[] = [
    {
      key: 'product',
      header: 'Product',
      primary: true,
      cell: (r) => (
        <Link href={`/app/preview/${r.id}`} className="text-violet underline-offset-2 hover:underline">
          {r.productName ?? 'Product'}
        </Link>
      ),
    },
    { key: 'campaign', header: 'Campaign', cell: (r) => r.campaignCode },
    { key: 'status', header: 'Status', cell: (r) => <StatusChip status={r.inProgress ? 'running' : r.status} /> },
    { key: 'held', header: 'Held steps', numeric: true, cell: (r) => r.steps.filter((s) => s.state === 'held').length },
    { key: 'started', header: 'Started', cell: (r) => <Timestamp at={r.createdAt} timeZone={timeZone} /> },
  ];
  return (
    <>
      <PageHeader
        back={{ href: '/app', label: 'Home' }}
        eyebrow="Campaigns"
        title="Campaign previews"
        description="Each preview researches the offer, plans the cost, drafts two videos and writes the distribution and measurement plans. Nothing is published or paid for."
        actions={canEdit ? <LinkButton href="/app/campaigns/new" icon="megaphone">Build campaign preview</LinkButton> : null}
      />
      <Card padded={false}>
        <DataTable
          caption="Campaign previews"
          columns={columns}
          rows={runs}
          rowKey={(r) => r.id}
          empty={<EmptyState variant="plain" icon="megaphone" title="No previews yet">Start one from a product: the studio drafts a campaign for you to review.</EmptyState>}
        />
      </Card>
    </>
  );
}
