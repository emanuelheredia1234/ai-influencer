import type { Ctx } from '@/server/core';
import { latestApprovedRender, listExports, type CampaignDetail, type CreativeSummary, type ExportPackage } from '@/server/creative';
import { ActionForm, Callout, Card, DataTable, EmptyState, LinkButton, SubmitButton, Timestamp, type Column } from '@/ui';
import { buildExportAction } from '../actions';
import { CreativePicker } from './creative-picker';

export async function ExportsTab({ ctx, campaign, creative }: { ctx: Ctx; campaign: CampaignDetail; creative: CreativeSummary | null }) {
  const tz = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  if (!creative) return <CreativePicker campaign={campaign} creative={null} tab="exports" />;
  if (!canEdit) {
    return (
      <>
        <CreativePicker campaign={campaign} creative={creative} tab="exports" />
        <Callout tone="info" title="Owners and editors only">
          Export packages contain the full video and its sources, so only owners and editors can download them.
        </Callout>
      </>
    );
  }
  const approved = await latestApprovedRender(ctx, creative.id);
  const exports = await listExports(ctx, creative.id);

  const columns: Column<ExportPackage>[] = [
    { key: 'file', header: 'Package', primary: true, cell: (e) => e.asset.label },
    { key: 'files', header: 'Files', numeric: true, cell: (e) => e.manifest.entries.length },
    { key: 'links', header: 'Tracked links', numeric: true, cell: (e) => e.manifest.links.length },
    { key: 'built', header: 'Built', cell: (e) => <Timestamp at={e.asset.createdAt} timeZone={tz} /> },
    {
      key: 'download',
      header: 'Download',
      actions: true,
      align: 'right',
      cell: (e) => (
        <LinkButton href={`/api/media/${e.asset.id}`} size="sm" variant="secondary" icon="download" external>
          Download
        </LinkButton>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <CreativePicker campaign={campaign} creative={creative} tab="exports" />
      <Card title="Export package">
        <p className="mb-4 text-sm text-slate">
          One zip per approved render: the vertical video, the editable script, captions (SRT and VTT), the thumbnail, the caption copy, the approved
          source references with page numbers, the call to action with one tracked link per placement, and a posting checklist. An exported file
          counts as exported, not published, until someone records the post.
        </p>
        {approved ? (
          <ActionForm action={buildExportAction} successMessage="The package is being built. Reload in a moment to download it." className="flex flex-col gap-2">
            <input type="hidden" name="campaignId" value={campaign.id} />
            <input type="hidden" name="creativeId" value={creative.id} />
            {exports.some((e) => e.manifest.renderId === approved.render.id) ? <input type="hidden" name="rebuild" value="1" /> : null}
            <div>
              <SubmitButton icon="download" pendingLabel="Queuing…">
                {exports.some((e) => e.manifest.renderId === approved.render.id) ? 'Build again (new links included)' : 'Build export package'}
              </SubmitButton>
            </div>
          </ActionForm>
        ) : (
          <Callout tone="info" title="No approved render yet">
            The owner approves a render after its quality review; then it can be exported.
          </Callout>
        )}
      </Card>
      <Card padded={false}>
        <DataTable
          caption="Export packages"
          columns={columns}
          rows={exports}
          rowKey={(e) => e.asset.id}
          empty={
            <EmptyState variant="plain" icon="download" title="No export yet">
              Packages you build appear here.
            </EmptyState>
          }
        />
      </Card>
    </div>
  );
}
