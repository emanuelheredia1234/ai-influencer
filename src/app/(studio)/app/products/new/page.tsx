import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, PageHeader } from '@/ui';

export const metadata: Metadata = { title: 'Add a product' };

/** Placeholder: the owning domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function NewProductPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        back={{ href: '/app/products', label: 'Products' }}
        title="Add a product"
        description="Paste a website URL, upload a file, or both. You see a preview before the studio asks for any account access."
      />
      <EmptyState icon="upload" title="The import form will appear here">
        It will accept PDF and DOCX files, pasted text and public pages you are allowed to use. The studio reads them as data, drafts the offer with a source for every field, and lists each claim next to the page it came from.
      </EmptyState>
    </>
  );
}
