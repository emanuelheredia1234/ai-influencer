import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { Callout, Card, NumberedSteps, PageHeader } from '@/ui';
import { createProductAction } from './actions';
import { NewProductForm } from './new-product-form';

export const metadata: Metadata = { title: 'Add a product' };

export default async function NewProductPage() {
  const ctx = await getPageCtx();
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  return (
    <>
      <PageHeader
        back={{ href: '/app/products', label: 'Products' }}
        eyebrow="New campaign"
        title="Promote a product"
        description="Paste a website address, upload a file, or both. Nothing is published and no price changes."
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Card title="Product sources">
          {canEdit ? (
            <NewProductForm action={createProductAction} />
          ) : (
            <Callout tone="info" title="Read-only">
              Your role is read-only in this workspace. Ask an owner or editor to add the product.
            </Callout>
          )}
        </Card>
        <Card title="What happens next" tone="wash">
          <NumberedSteps
            steps={[
              { title: 'Read the sources', body: 'Every passage keeps its page, section or address. Scanned pages are flagged, never guessed.' },
              { title: 'Draft the offer', body: 'Each fact links to the passage it came from. Audience notes are marked as hypotheses.' },
              { title: 'Check the claims', body: 'Statements without evidence are removed; you approve what may be said.' },
              { title: 'Build the campaign preview', body: 'A preview only: no publication, no price change, no spending.' },
            ]}
          />
        </Card>
      </div>
    </>
  );
}
