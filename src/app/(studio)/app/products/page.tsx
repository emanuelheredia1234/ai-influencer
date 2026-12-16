import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listProducts, type ProductSummary } from '@/server/evidence';
import { Card, Chip, DataTable, EmptyState, LinkButton, Money, PageHeader, StatusChip, Timestamp, type Column } from '@/ui';
import { HEALTH_LABEL, KIND_LABEL, MODE_LABEL } from './_lib';

export const metadata: Metadata = { title: 'Products' };

export default async function ProductsPage() {
  const ctx = await getPageCtx();
  const timeZone = ctx.workspace.settings.timezone;
  const products = await listProducts(ctx);
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';

  const columns: Column<ProductSummary>[] = [
    {
      key: 'name',
      header: 'Product',
      primary: true,
      cell: (p) => (
        <Link href={`/app/products/${p.product.id}`} className="font-semibold text-violet underline-offset-2 hover:underline">
          {p.product.name}
        </Link>
      ),
    },
    { key: 'mode', header: 'Mode', cell: (p) => MODE_LABEL[p.product.mode] },
    { key: 'kind', header: 'Kind', cell: (p) => KIND_LABEL[p.product.kind] },
    { key: 'status', header: 'Sources', cell: (p) => (p.sourceCount === 0 ? <Chip tone="review">No sources</Chip> : <StatusChip status={p.health} label={HEALTH_LABEL[p.health]} />) },
    {
      key: 'offer',
      header: 'Offer',
      cell: (p) =>
        p.currentOffer ? (
          <span className="inline-flex flex-wrap items-center gap-2">
            <StatusChip status={p.currentOffer.status} />
            <span className="text-sm text-slate">v{p.currentOffer.versionNo}</span>
          </span>
        ) : null,
    },
    {
      key: 'price',
      header: 'Price',
      numeric: true,
      cell: (p) =>
        p.currentOffer?.priceCopySuppressed ? (
          <Chip tone="held">Price on hold</Chip>
        ) : (
          <Money minor={p.currentOffer?.priceMinor ?? null} currency={p.currentOffer?.currency ?? ctx.workspace.settings.currency} />
        ),
    },
    { key: 'conflicts', header: 'Open conflicts', numeric: true, cell: (p) => (p.openConflicts > 0 ? <Chip tone="held">{p.openConflicts}</Chip> : '0') },
    { key: 'checked', header: 'Last good check', cell: (p) => (p.product.lastRefreshOkAt ? <Timestamp at={p.product.lastRefreshOkAt} timeZone={timeZone} mode="date" /> : null) },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Products"
        description="What you sell or plan to sell. Each product keeps its sources, its offer and the claims the studio may use."
        actions={
          canEdit ? (
            <LinkButton href="/app/products/new" icon="plus">
              Add a product
            </LinkButton>
          ) : null
        }
      />
      {products.length === 0 ? (
        <EmptyState
          icon="box"
          title="No products yet"
          action={
            canEdit ? (
              <LinkButton href="/app/products/new" icon="plus">
                Add a product
              </LinkButton>
            ) : null
          }
        >
          Paste a website address, upload the product file, or both. The studio reads them, drafts the offer with a source for every fact, and lists the statements you can use.
        </EmptyState>
      ) : (
        <Card padded={false}>
          <DataTable caption="Products in this workspace" columns={columns} rows={products} rowKey={(p) => p.product.id} />
        </Card>
      )}
    </>
  );
}
