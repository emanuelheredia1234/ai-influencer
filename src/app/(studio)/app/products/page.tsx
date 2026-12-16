import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, LinkButton, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Products' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function ProductsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Products"
        description="What you sell or plan to sell. Each product keeps its sources, its offer and the claims the studio may use."
        actions={
          <LinkButton href="/app/products/new" icon="plus">
            Add a product
          </LinkButton>
        }
      />
      <EmptyState icon="box" title="Your products will appear here">
        For each product: its owner, its sources and when they were last refreshed, approved and restricted claims, rights, and whether the destination and checkout are current, changed, failed or overdue.
      </EmptyState>
    </>
  );
}
