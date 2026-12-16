import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listLandingPages, trafficFormOptions, type LandingPageSummary } from '@/server/traffic';
import { ActionForm, Callout, Card, DataTable, EmptyState, PageHeader, Select, StatusChip, SubmitButton, TextField, Timestamp, type Column } from '@/ui';
import { createPageAction } from './actions';
import { ContentFields } from './content-fields';

export const metadata: Metadata = { title: 'Pages' };

export default async function PagesPage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const pages = await listLandingPages(ctx);
  const options = await trafficFormOptions(ctx);
  const productName = new Map(options.products.map((p) => [p.id, p.name]));

  const columns: Column<LandingPageSummary>[] = [
    {
      key: 'page',
      header: 'Page',
      primary: true,
      cell: (p) => (
        <Link href={`/app/pages/${p.id}`} className="num text-violet hover:underline [overflow-wrap:anywhere]">
          /p/{p.slug}
        </Link>
      ),
    },
    { key: 'product', header: 'Product', cell: (p) => productName.get(p.productId) ?? null },
    { key: 'status', header: 'Status', cell: (p) => <StatusChip status={p.status} /> },
    { key: 'live', header: 'Live version', cell: (p) => p.currentLabel },
    { key: 'versions', header: 'Versions', numeric: true, cell: (p) => p.versionCount },
    { key: 'updated', header: 'Updated', cell: (p) => <Timestamp at={p.updatedAt} timeZone={timeZone} /> },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Release"
        title="Pages"
        description="First-party landing pages. Every edit is a new version; publishing keeps the previous one for a one-tap rollback. The price always comes from the offer."
      />
      <div className="space-y-4">
        <Card title="Landing pages" padded={false}>
          <DataTable
            caption="Landing pages"
            columns={columns}
            rows={pages}
            rowKey={(p) => p.id}
            empty={
              <EmptyState variant="plain" icon="page" title="No landing pages yet">
                A page you control lets the studio count visits, sample views and checkout starts, not only clicks.
              </EmptyState>
            }
          />
        </Card>
        {canEdit && options.offerVersions.length > 0 ? (
          <Card title="New landing page">
            <ActionForm action={createPageAction} aria-label="Create a landing page">
              <div className="grid gap-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Select
                    name="offerVersionId"
                    label="Offer"
                    required
                    placeholder="Choose an offer version"
                    options={options.offerVersions.map((o) => ({
                      value: `${o.productId}:${o.id}`,
                      label: `${productName.get(o.productId) ?? 'Product'} · v${o.versionNo} · ${o.title}`,
                    }))}
                    hint="The page shows this offer's price and checks."
                  />
                  <TextField name="slug" label="Page address" optional hint="Lowercase, e.g. monday-map. Empty: made from the product name." spellCheck={false} autoCapitalize="none" />
                </div>
                <ContentFields samples={[]} samplesLater />
                <p className="text-sm text-slate">Sample images can be added in the next version, once the page knows its product.</p>
                <div>
                  <SubmitButton icon="plus" pendingLabel="Creating…">
                    Create draft page
                  </SubmitButton>
                </div>
              </div>
            </ActionForm>
          </Card>
        ) : canEdit ? (
          <Callout tone="info" title="No offer yet">
            Add a product and review its offer first. A landing page always shows one offer version.
          </Callout>
        ) : null}
      </div>
    </>
  );
}
