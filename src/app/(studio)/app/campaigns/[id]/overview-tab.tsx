import type { Ctx } from '@/server/core';
import { listActivity } from '@/server/core';
import type { CampaignDetail } from '@/server/creative';
import { getOfferVersion } from '@/server/evidence';
import { Card, ConfirmButton, DataTable, EvidenceLabel, KeyValueRows, Money, StatTiles, Timestamp, type Column } from '@/ui';
import { setCampaignStatusAction } from '../actions';
import { OUTCOME_LABEL } from '../_lib';
import { PilotWeeks } from '../_parts/pilot-weeks';

type Priority = NonNullable<CampaignDetail['plan']>['priorities'][number];

export async function OverviewTab({ ctx, campaign }: { ctx: Ctx; campaign: CampaignDetail }) {
  const tz = ctx.workspace.settings.timezone;
  const offer = campaign.offerVersionId ? await getOfferVersion(ctx, campaign.offerVersionId) : null;
  const activity = await listActivity(ctx, { campaignId: campaign.id, limit: 12 });
  const isOwner = ctx.actor.role === 'owner';
  const plan = campaign.plan;
  const approved = campaign.creatives.filter((c) => c.currentRevision?.status === 'approved').length;
  const rendered = campaign.creatives.filter((c) => c.currentRender?.status === 'succeeded').length;

  const planColumns: Column<Priority>[] = [
    { key: 'title', header: 'Priority', primary: true, cell: (p) => p.title },
    { key: 'reason', header: 'Why', long: true, cell: (p) => p.reason },
    { key: 'cost', header: 'Estimated cost', numeric: true, cell: (p) => <Money minor={p.estimatedCostMinor} currency={campaign.currency} /> },
  ];

  return (
    <div className="space-y-4">
      <StatTiles
        tiles={[
          { label: 'Videos', value: String(campaign.creatives.length) },
          { label: 'Scripts approved', value: String(approved) },
          { label: 'Rendered', value: String(rendered) },
          {
            label: 'Production cost',
            value: <Money minor={campaign.productionCostMinor} currency={campaign.currency} />,
            evidence: campaign.productionCostMinor === null ? 'unknown' : 'modeled',
            hint: 'Settled render costs, failed attempts included.',
          },
        ]}
      />
      <Card title="Campaign record">
        <KeyValueRows
          rows={[
            { label: 'Product', value: campaign.productName },
            {
              label: 'Offer version',
              value: offer ? `Version ${offer.versionNo} (${offer.status.replace('_', ' ')})${offer.priceCopySuppressed ? ', price copy suppressed' : ''}` : null,
            },
            { label: 'Presenter', value: campaign.presenterName ? `${campaign.presenterName}, character revision ${String(campaign.presenterRevisionNo ?? 1).padStart(2, '0')}` : null },
            { label: 'Primary goal', value: OUTCOME_LABEL[campaign.primaryOutcome] },
            { label: 'Spending limit', value: campaign.budgetCapMinor === null ? 'Monthly limit only' : <Money minor={campaign.budgetCapMinor} currency={campaign.currency} /> },
            { label: 'Ads', value: campaign.noAds ? 'None: organic posts only' : 'Allowed' },
            { label: 'Started', value: campaign.startsAt ? <Timestamp at={campaign.startsAt} timeZone={tz} mode="date" /> : null },
          ]}
        />
        {isOwner ? (
          <div className="mt-4 flex flex-wrap gap-2">
            {campaign.status === 'preview' || campaign.status === 'draft' || campaign.status === 'paused' ? (
              <ConfirmButton
                action={setCampaignStatusAction.bind(null, campaign.id, 'active')}
                title={`Start campaign ${campaign.code}?`}
                body="Approved videos of this campaign can then be released. Each release still needs its own approval."
                confirmLabel="Start campaign"
                confirmVariant="primary"
                size="sm"
              >
                Start campaign
              </ConfirmButton>
            ) : null}
            {campaign.status === 'active' ? (
              <ConfirmButton action={setCampaignStatusAction.bind(null, campaign.id, 'paused')} title={`Pause campaign ${campaign.code}?`} confirmLabel="Pause" size="sm">
                Pause
              </ConfirmButton>
            ) : null}
            {campaign.status !== 'archived' ? (
              <ConfirmButton
                action={setCampaignStatusAction.bind(null, campaign.id, 'archived')}
                title={`Archive campaign ${campaign.code}?`}
                body="It leaves the campaign list. Its records, costs and orders stay."
                confirmLabel="Archive"
                confirmVariant="danger"
                size="sm"
                variant="quiet"
              >
                Archive
              </ConfirmButton>
            ) : null}
          </div>
        ) : null}
      </Card>

      {plan ? (
        <Card title="Plan" padded={false}>
          <div className="px-4 pt-4 text-sm text-slate sm:px-5">
            {plan.reason} Stop date: <span className="num">{plan.stopDate}</span>. Cost ceiling: <Money minor={plan.costCeilingMinor} currency={campaign.currency} />{' '}
            <EvidenceLabel kind="modeled" />
          </div>
          <DataTable caption="Plan priorities" columns={planColumns} rows={plan.priorities} rowKey={(p) => p.title} />
        </Card>
      ) : null}
      {plan?.weeks?.length ? (
        <Card title="Four-week pilot" padded={false}>
          <PilotWeeks weeks={plan.weeks} reportingWindowClosesOn={plan.reportingWindowClosesOn} />
        </Card>
      ) : null}

      <Card title="Recent activity" padded={false}>
        <DataTable
          caption="Recent activity of this campaign"
          columns={[
            { key: 'when', header: 'When', cell: (a) => <Timestamp at={a.createdAt} timeZone={tz} /> },
            { key: 'what', header: 'What happened', long: true, primary: true, cell: (a) => a.summary },
          ]}
          rows={activity}
          rowKey={(a) => a.id}
          empty="Nothing has happened in this campaign yet."
        />
      </Card>
    </div>
  );
}
