import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { appUrl } from '@/lib/env';
import { listLinks, trafficFormOptions, type LinkSummary } from '@/server/traffic';
import {
  ActionForm,
  Callout,
  Card,
  ConfirmButton,
  CopyButton,
  DataTable,
  EmptyState,
  EvidenceLabel,
  PageHeader,
  Select,
  StatTiles,
  StatusChip,
  SubmitButton,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import { createLinkAction, setLinkEnabledAction } from './actions';
import { LinkResult } from './link-result';

export const metadata: Metadata = { title: 'Links' };

const KIND_LABEL: Record<LinkSummary['kind'], string> = {
  placement: 'One placement',
  profile_shared: 'Shared profile link',
  test: 'Test',
};

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export default async function LinksPage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const [links, options] = [await listLinks(ctx), await trafficFormOptions(ctx)];
  const base = appUrl();
  const pageSlug = new Map(options.pages.map((p) => [p.id, p.slug]));
  const campaignCode = new Map(options.campaigns.map((c) => [c.id, c.code]));
  const creativeCode = new Map(options.creatives.map((c) => [c.id, c.code]));

  const totalClicks = links.reduce((n, l) => n + l.clicks, 0);
  const filtered = links.reduce((n, l) => n + l.filteredClicks, 0);

  const columns: Column<LinkSummary>[] = [
    {
      key: 'link',
      header: 'Link',
      primary: true,
      cell: (l) => (
        <span className="flex flex-col">
          <span className="num [overflow-wrap:anywhere]">/go/{l.slug}</span>
          <span className="text-xs font-normal text-slate">
            {l.code} · {KIND_LABEL[l.kind]}
          </span>
        </span>
      ),
    },
    {
      key: 'placement',
      header: 'Placement',
      cell: (l) =>
        [l.placement, l.campaignId ? campaignCode.get(l.campaignId) : null, l.creativeId ? creativeCode.get(l.creativeId) : null, l.channel]
          .filter(Boolean)
          .join(' · '),
    },
    {
      key: 'destination',
      header: 'Destination',
      cell: (l) =>
        l.destinationKind === 'landing_page' ? (
          <span className="num [overflow-wrap:anywhere]">/p/{l.landingPageId ? (pageSlug.get(l.landingPageId) ?? '?') : '?'}</span>
        ) : (
          <span className="[overflow-wrap:anywhere]">{hostOf(l.destinationUrl)}</span>
        ),
    },
    { key: 'clicks', header: 'Clicks', numeric: true, cell: (l) => l.clicks },
    { key: 'filtered', header: 'Filtered', numeric: true, cell: (l) => l.filteredClicks },
    { key: 'last', header: 'Last click', cell: (l) => (l.lastClickAt ? <Timestamp at={l.lastClickAt} timeZone={timeZone} /> : null) },
    { key: 'status', header: 'Status', cell: (l) => <StatusChip status={l.status} /> },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (l) => (
        <span className="flex flex-wrap justify-end gap-2">
          <CopyButton value={`${base}/go/${l.slug}`} label="Copy" size="sm" />
          {canEdit && l.status === 'active' ? (
            <ConfirmButton
              action={setLinkEnabledAction.bind(null, l.id, false)}
              title={`Disable /go/${l.slug}?`}
              body="Anyone who taps it sees “This link is no longer active”. Posts that carry it keep the address."
              confirmLabel="Disable link"
              confirmVariant="danger"
              variant="secondary"
              size="sm"
            >
              Disable
            </ConfirmButton>
          ) : null}
          {canEdit && l.status === 'disabled' ? (
            <ConfirmButton
              action={setLinkEnabledAction.bind(null, l.id, true)}
              title={`Re-enable /go/${l.slug}?`}
              body="The link redirects to its destination again."
              confirmLabel="Re-enable"
              variant="secondary"
              size="sm"
            >
              Re-enable
            </ConfirmButton>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Links"
        description="Each clickable placement gets its own /go/ address, so its clicks are counted on their own. Links carry opaque codes only, never personal data."
      />
      <div className="space-y-4">
        <StatTiles
          tiles={[
            { label: 'Tracked links', value: links.length },
            { label: 'Clicks', value: totalClicks, evidence: 'observed', hint: 'People only' },
            { label: 'Filtered out', value: filtered, hint: 'Previews, bots, prefetches and tests' },
          ]}
        />
        <Card title="Tracked links" padded={false}>
          <DataTable
            caption="Tracked links with their filtered click counts"
            columns={columns}
            rows={links}
            rowKey={(l) => l.id}
            empty={
              <EmptyState variant="plain" icon="link" title="No tracked links yet">
                Create one link per placement: one per video, one for a shared profile link.
              </EmptyState>
            }
          />
          <p className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 text-xs text-slate">
            <EvidenceLabel kind="observed" /> Click counts come from the redirect. Visits, orders and revenue depend on the destination.
          </p>
        </Card>

        {canEdit ? (
          <Card title="New link">
            <ActionForm action={createLinkAction} resetOnSuccess aria-label="Create a tracked link">
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField name="placementCode" label="Placement code" hint="Short code for this placement, e.g. P1." required autoCapitalize="characters" spellCheck={false} />
                <Select
                  name="kind"
                  label="What it is for"
                  defaultValue="placement"
                  options={[
                    { value: 'placement', label: 'One video or placement (creative credit)' },
                    { value: 'profile_shared', label: 'Shared profile link (account credit only)' },
                    { value: 'test', label: 'Test link (never counted)' },
                  ]}
                />
                <Select name="campaignId" label="Campaign" optional placeholder="No campaign" options={options.campaigns.map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))} />
                <Select name="creativeId" label="Creative" optional placeholder="No creative" options={options.creatives.map((c) => ({ value: c.id, label: `${c.code} · ${c.title}` }))} />
                <Select
                  name="channel"
                  label="Channel"
                  optional
                  placeholder="Not set"
                  options={[
                    { value: 'tiktok', label: 'TikTok' },
                    { value: 'instagram', label: 'Instagram' },
                    { value: 'youtube', label: 'YouTube' },
                    { value: 'owned_web', label: 'Own website' },
                    { value: 'email', label: 'Email' },
                  ]}
                />
                <TextField name="slug" label="Short address" optional hint="Leave empty to make one from the codes, e.g. mm-b03." spellCheck={false} autoCapitalize="none" />
                <Select
                  name="landingPageId"
                  label="Landing page"
                  optional
                  placeholder="Not a landing page"
                  hint="Your own page: visits and checkouts can be measured."
                  options={options.pages.map((p) => ({ value: p.id, label: `/p/${p.slug}` }))}
                />
                <TextField
                  name="externalUrl"
                  type="url"
                  label="Or a seller address"
                  optional
                  hint="https only in practice. It is opened once to check it works. Clicks only are measured."
                  spellCheck={false}
                  autoCapitalize="none"
                />
              </div>
              <LinkResult />
              <div>
                <SubmitButton icon="link" pendingLabel="Checking the destination…">
                  Create link
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : (
          <Callout tone="info" title="Read-only">
            Ask an editor or the owner to create links.
          </Callout>
        )}
      </div>
    </>
  );
}
