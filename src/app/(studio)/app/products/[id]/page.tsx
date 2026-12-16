import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Product' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  await getPageCtx();
  const { id } = await params;
  return (
    <>
      <PageHeader
        back={{ href: '/app/products', label: 'Products' }}
        eyebrow="Product"
        title="Product record"
      />
      <EmptyState icon="box" title="This product’s record will appear here">
        Sources with dated versions, the offer and the evidence for each field, the claim register with a decision for every statement, open conflicts such as a price mismatch, and the rights that allow samples in public renders.
        <span className="num mt-2 block text-sm">
          Product ID: {id}
        </span>
      </EmptyState>
    </>
  );
}
