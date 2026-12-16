import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { AccessEntry, ActivityEntry } from '@/server/core';
import { accessLogPage, activityPage, parseActivityFilters, WORKFLOW_LABEL, WORKFLOWS, type ActivityFilters } from '@/server/operations';
import { Button, Card, DataTable, EmptyState, LinkButton, PageHeader, Pagination, Select, StatusChip, Tabs, TextField, Timestamp, type Column } from '@/ui';

export const metadata: Metadata = { title: 'Activity' };

const ACTOR: Record<string, string> = { user: 'Person', system: 'Studio', ai: 'Studio AI', webhook: 'Provider event', public: 'Visitor' };

function query(filters: ActivityFilters, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...filters, before: undefined, limit: undefined, ...extra })) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** The decision log (REQUIREMENTS R2) and, for owners, the access log (F6). */
export default async function ActivityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const raw = await searchParams;
  const timeZone = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const view = raw.view === 'access' && isOwner ? 'access' : 'activity';
  const filters = parseActivityFilters(raw);

  const header = (
    <PageHeader
      eyebrow="Workspace"
      title="Activity"
      description="What the studio and the people in this workspace did, in order. Filter by order to trace one purchase from click to refund."
    />
  );
  const tabs = isOwner ? (
    <Tabs
      label="Logs"
      current={view === 'access' ? '/app/activity?view=access' : '/app/activity'}
      items={[
        { href: '/app/activity', label: 'Activity' },
        { href: '/app/activity?view=access', label: 'Access log' },
      ]}
    />
  ) : null;

  if (view === 'access') {
    const entries = await accessLogPage(ctx, { limit: 100 });
    const columns: Column<AccessEntry>[] = [
      { key: 'when', header: 'When', cell: (e) => <Timestamp at={e.createdAt} timeZone={timeZone} /> },
      { key: 'decision', header: 'Decision', cell: (e) => <StatusChip status={e.decision} /> },
      { key: 'what', header: 'Resource', primary: true, cell: (e) => `${e.resourceType} ${e.resourceId}` },
      { key: 'action', header: 'Action', cell: (e) => e.action },
      { key: 'who', header: 'Requested by', cell: (e) => ACTOR[e.actorType] ?? e.actorType },
      { key: 'reason', header: 'Reason', long: true, cell: (e) => e.reason },
    ];
    return (
      <>
        {header}
        {tabs}
        <Card padded={false} className="mt-4">
          <DataTable
            caption="Access decisions for private files"
            columns={columns}
            rows={entries}
            rowKey={(e) => e.id}
            empty={<EmptyState variant="plain" icon="lock" title="No access decisions yet">Downloads, renders and sample pages record each allowed or denied request here.</EmptyState>}
          />
        </Card>
      </>
    );
  }

  const page = await activityPage(ctx, filters);
  const columns: Column<ActivityEntry>[] = [
    { key: 'when', header: 'When', cell: (e) => <Timestamp at={e.createdAt} timeZone={timeZone} /> },
    { key: 'summary', header: 'What happened', primary: true, long: true, cell: (e) => e.summary },
    { key: 'workflow', header: 'Workflow', cell: (e) => WORKFLOW_LABEL[e.workflow] ?? e.workflow },
    { key: 'who', header: 'By', cell: (e) => ACTOR[e.actorType] ?? e.actorType },
    {
      key: 'refs',
      header: 'Record',
      cell: (e) =>
        e.orderId ? (
          <Link className="text-violet underline" href={`/app/activity${query({}, { order: e.orderId })}`}>
            Order trace
          </Link>
        ) : e.campaignId ? (
          <Link className="text-violet underline" href={`/app/activity${query({}, { campaign: e.campaignId })}`}>
            Campaign
          </Link>
        ) : null,
    },
  ];
  // "Load more" grows the page up to 200 entries, then continues from the oldest one shown.
  const shownLimit = filters.limit ?? 50;
  const moreHref = !page.nextBefore
    ? null
    : shownLimit < 200 && !filters.before
      ? `/app/activity${query(filters, { limit: String(shownLimit + 50) })}`
      : `/app/activity${query(filters, { before: page.nextBefore, limit: '200' })}`;
  const active = Boolean(filters.workflow || filters.campaign || filters.product || filters.order || filters.job);

  return (
    <>
      {header}
      {tabs}
      <div className="mt-4 space-y-4">
        <Card title="Filter">
          <form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Select
              name="workflow"
              label="Workflow"
              defaultValue={filters.workflow ?? ''}
              placeholder="All workflows"
              options={WORKFLOWS.map((w) => ({ value: w, label: WORKFLOW_LABEL[w] }))}
            />
            <TextField name="campaign" label="Campaign id" defaultValue={filters.campaign ?? ''} optional autoComplete="off" spellCheck={false} />
            <TextField name="product" label="Product id" defaultValue={filters.product ?? ''} optional autoComplete="off" spellCheck={false} />
            <TextField name="order" label="Order id" defaultValue={filters.order ?? ''} optional autoComplete="off" spellCheck={false} hint="Shows one order’s whole trace." />
            <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-4">
              <Button type="submit" variant="secondary">
                Apply filters
              </Button>
              {active ? (
                <LinkButton href="/app/activity" variant="quiet">
                  Clear filters
                </LinkButton>
              ) : null}
            </div>
          </form>
        </Card>
        <Card padded={false}>
          <DataTable
            caption="Activity, newest first"
            columns={columns}
            rows={page.entries}
            rowKey={(e) => e.id}
            empty={
              <EmptyState variant="plain" icon="activity" title={active ? 'Nothing matches these filters' : 'No activity yet'}>
                Every state change is recorded with who or what made it: a person, the studio, the AI or a provider event.
              </EmptyState>
            }
          />
          <Pagination shown={page.entries.length} noun="entries" nextHref={moreHref} />
        </Card>
      </div>
    </>
  );
}
