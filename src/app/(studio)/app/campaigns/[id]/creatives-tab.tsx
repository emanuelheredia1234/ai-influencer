import Link from 'next/link';
import type { Ctx } from '@/server/core';
import { ANGLE_LABEL, type CampaignDetail, type CreativeSummary } from '@/server/creative';
import { ActionForm, Card, DataTable, EmptyState, Money, Select, StatusChip, SubmitButton, type Column } from '@/ui';
import { addCreativeAction } from '../actions';
import { seconds, tabHref } from '../_lib';

export function CreativesTab({ ctx, campaign }: { ctx: Ctx; campaign: CampaignDetail }) {
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const columns: Column<CreativeSummary>[] = [
    {
      key: 'code',
      header: 'Video',
      primary: true,
      cell: (c) => (
        <Link href={tabHref(campaign.id, 'scripts', c.id)} className="text-violet underline-offset-2 hover:underline">
          <span className="num mr-1.5">{c.code}</span>
          {ANGLE_LABEL[c.angle]}
        </Link>
      ),
    },
    { key: 'status', header: 'Status', cell: (c) => <StatusChip status={c.status} /> },
    {
      key: 'script',
      header: 'Script',
      cell: (c) =>
        c.currentRevision ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="num">r{c.currentRevision.revisionNo}</span>
            <StatusChip status={c.currentRevision.status} />
          </span>
        ) : (
          'Drafting…'
        ),
    },
    { key: 'length', header: 'Length', numeric: true, cell: (c) => seconds(c.currentRevision?.storyboard.at(-1)?.endMs ?? null) },
    { key: 'render', header: 'Render', cell: (c) => (c.currentRender ? <StatusChip status={c.currentRender.status} /> : null) },
    {
      key: 'cost',
      header: 'Last render cost',
      numeric: true,
      cell: (c) => <Money minor={c.currentRender?.actualCostMinor ?? null} currency={campaign.currency} />,
    },
  ];

  return (
    <div className="space-y-4">
      <Card padded={false}>
        <DataTable
          caption="Videos of this campaign"
          columns={columns}
          rows={campaign.creatives}
          rowKey={(c) => c.id}
          empty={
            <EmptyState variant="plain" icon="megaphone" title="No videos yet">
              Add a product tour or a worked example. The studio drafts its storyboard for your review.
            </EmptyState>
          }
        />
      </Card>
      {canEdit && campaign.status !== 'archived' && campaign.status !== 'completed' ? (
        <Card title="Add a video">
          <ActionForm action={addCreativeAction} successMessage="Added. The studio is drafting its storyboard." className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <input type="hidden" name="campaignId" value={campaign.id} />
            <Select
              name="angle"
              label="Approach"
              defaultValue="worked_example"
              className="sm:flex-1"
              options={[
                { value: 'product_tour', label: 'A / Product tour: what is included and who it is for' },
                { value: 'worked_example', label: 'B / Worked example: solve one problem on the sample' },
                { value: 'objection', label: 'C / Objection: answer one buyer question' },
              ]}
            />
            <SubmitButton icon="plus" pendingLabel="Adding…">
              Add and draft
            </SubmitButton>
          </ActionForm>
        </Card>
      ) : null}
    </div>
  );
}
