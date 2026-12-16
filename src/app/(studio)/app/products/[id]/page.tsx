import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { getProductRecord } from '@/server/evidence';
import { NotFoundError } from '@/lib/errors';
import { Callout, LinkButton, PageHeader, StatusChip, Tabs } from '@/ui';
import { buildPreviewHref, HEALTH_LABEL, tabOf, type ProductTab } from '../_lib';
import { ClaimsTab } from './claims-tab';
import { ConflictsTab } from './conflicts-tab';
import { OfferTab } from './offer-tab';
import { RecordTab } from './record-tab';
import { RightsTab } from './rights-tab';
import { SourcesTab } from './sources-tab';

export const metadata: Metadata = { title: 'Product' };

const TAB_LABEL: Record<ProductTab, string> = {
  record: 'Record',
  sources: 'Sources',
  offer: 'Offer',
  claims: 'Claims',
  conflicts: 'Conflicts',
  rights: 'Rights',
};

export default async function ProductPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getPageCtx();
  const { id } = await params;
  const query = await searchParams;
  const tab = tabOf(query.tab);
  const notice = typeof query.notice === 'string' ? query.notice.slice(0, 500) : null;

  let record;
  try {
    record = await getProductRecord(ctx, id);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const base = `/app/products/${id}`;
  const counts: Partial<Record<ProductTab, number>> = {
    sources: record.sources.length,
    conflicts: record.openConflicts.length,
  };

  return (
    <>
      <PageHeader
        back={{ href: '/app/products', label: 'Products' }}
        eyebrow="Product"
        title={record.product.name}
        chip={<StatusChip status={record.health} label={HEALTH_LABEL[record.health]} />}
        description={`Owner: ${record.owner}. ${record.product.mode === 'creation' ? 'Create a product' : 'Promote a product'}.`}
        actions={
          record.currentOffer ? (
            <LinkButton href={buildPreviewHref(id)} icon="megaphone">
              Build campaign preview
            </LinkButton>
          ) : null
        }
      />
      {notice ? (
        <Callout tone="warning" title="Saved, with a problem" className="mb-4">
          {notice}
        </Callout>
      ) : query.created ? (
        <Callout tone="success" title="Product added" className="mb-4">
          The studio is reading the sources. The offer and the claim register appear here when they are ready.
        </Callout>
      ) : null}
      <Tabs
        label="Product sections"
        current={tab === 'record' ? base : `${base}?tab=${tab}`}
        items={(Object.keys(TAB_LABEL) as ProductTab[]).map((key) => ({
          href: key === 'record' ? base : `${base}?tab=${key}`,
          label: TAB_LABEL[key],
          ...(counts[key] !== undefined ? { count: counts[key] } : {}),
        }))}
      />
      {tab === 'record' ? <RecordTab ctx={ctx} record={record} /> : null}
      {tab === 'sources' ? <SourcesTab ctx={ctx} record={record} /> : null}
      {tab === 'offer' ? <OfferTab ctx={ctx} record={record} /> : null}
      {tab === 'claims' ? <ClaimsTab ctx={ctx} productId={id} /> : null}
      {tab === 'conflicts' ? <ConflictsTab ctx={ctx} record={record} /> : null}
      {tab === 'rights' ? <RightsTab ctx={ctx} record={record} /> : null}
    </>
  );
}
