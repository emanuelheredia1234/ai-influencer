import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { LandingContent } from '@/db/types';
import { appUrl } from '@/lib/env';
import { funnelCounts, getLandingPage, publicSamplesOfProduct, type LandingPageVersion } from '@/server/traffic';
import {
  ActionForm,
  Callout,
  Card,
  ConfirmButton,
  CopyButton,
  DataTable,
  KeyValueRows,
  LinkButton,
  Money,
  PageHeader,
  StatTiles,
  StatusChip,
  SubmitButton,
  Timestamp,
  type Column,
} from '@/ui';
import { addVersionAction, approveVersionAction, publishVersionAction, rollbackPageAction } from '../actions';
import { ContentFields } from '../content-fields';

export const metadata: Metadata = { title: 'Landing page' };

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** A compact, read-only rendering of one version for the owner (preview before publishing). */
function VersionPreview({ content, priceLine }: { content: LandingContent; priceLine: string }) {
  return (
    <div className="space-y-3 rounded-xl border border-line bg-mist p-4">
      <p className="eyebrow text-slate">Order: {content.order.join(' → ')}</p>
      <p className="text-xl font-semibold text-ink [overflow-wrap:anywhere]">{content.headline}</p>
      {content.subhead ? <p className="text-slate">{content.subhead}</p> : null}
      {content.bullets.length > 0 ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink">
          {content.bullets.map((b, i) => (
            <li key={i}>{b.text}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-sm text-slate">
        {content.sampleAssetIds.length} sample image{content.sampleAssetIds.length === 1 ? '' : 's'} · Button “{content.ctaLabel}” · {priceLine}
      </p>
    </div>
  );
}

export default async function LandingPageDetail({ params, searchParams }: Props) {
  const { id } = await params;
  const query = await searchParams;
  const ctx = await getPageCtx();
  const detail = await getLandingPage(ctx, id);
  if (!detail) notFound();
  const { page, versions, current, previous, offer } = detail;
  const timeZone = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const samples = await publicSamplesOfProduct(ctx, page.productId);
  const funnel = await funnelCounts(ctx, { landingPageId: page.id });
  const pageUrl = `${appUrl()}/p/${page.slug}`;
  const previewId = typeof query.v === 'string' ? query.v : (current?.id ?? versions[0]?.id);
  const preview = versions.find((v) => v.id === previewId) ?? null;
  const suppressed = !offer || offer.priceCopySuppressed || offer.priceMinor === null || offer.status === 'on_hold';
  const priceLine = suppressed ? 'price hidden: “Price being confirmed”, no button' : preview?.content.showPrice ? 'price shown' : 'price not shown';

  const columns: Column<LandingPageVersion>[] = [
    {
      key: 'version',
      header: 'Version',
      primary: true,
      cell: (v) => (
        <span>
          {v.label} <span className="font-normal text-slate">#{v.versionNo}</span>
          {v.id === page.currentVersionId ? <span className="ml-2 text-xs font-medium text-done">live</span> : null}
          {v.id === page.previousVersionId ? <span className="ml-2 text-xs font-medium text-slate">rollback</span> : null}
        </span>
      ),
    },
    { key: 'headline', header: 'Headline', long: true, cell: (v) => v.content.headline },
    { key: 'status', header: 'Status', cell: (v) => <StatusChip status={v.status} /> },
    { key: 'created', header: 'Saved', cell: (v) => <Timestamp at={v.createdAt} timeZone={timeZone} /> },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (v) => (
        <span className="flex flex-wrap justify-end gap-2">
          <LinkButton href={`/app/pages/${page.id}?v=${v.id}#preview`} variant="quiet" size="sm">
            Preview
          </LinkButton>
          {isOwner && v.status === 'draft' ? (
            <ConfirmButton
              action={approveVersionAction.bind(null, v.id)}
              title={`Approve version ${v.label} for public use?`}
              body="It does not go live. An approved version can be published or used as the variant of a page test."
              confirmLabel="Approve"
              variant="secondary"
              size="sm"
            >
              Approve
            </ConfirmButton>
          ) : null}
          {isOwner && v.id !== page.currentVersionId && v.status !== 'on_hold' && v.status !== 'retired' ? (
            <ConfirmButton
              action={publishVersionAction.bind(null, v.id)}
              title={`Publish version ${v.label}?`}
              body="Visitors see it from now on. The version live now is kept for rollback."
              confirmLabel="Publish"
              size="sm"
            >
              Publish
            </ConfirmButton>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/pages', label: 'Pages' }}
        eyebrow="Landing page"
        title={`/p/${page.slug}`}
        chip={<StatusChip status={page.status} />}
        actions={
          page.status === 'published' ? (
            <>
              <CopyButton value={pageUrl} label="Copy address" variant="secondary" />
              <LinkButton href={`/p/${page.slug}`} external variant="secondary" icon="external">
                Open
              </LinkButton>
            </>
          ) : null
        }
      />
      <div className="space-y-4">
        {offer?.status === 'superseded' ? (
          <Callout tone="held" title="This page sells a replaced offer">
            Version {offer.versionNo} of the offer was replaced, so the page takes no orders. Save a new version below: it uses the current
            offer. Publish it once that offer is approved; the address and its links stay the same.
          </Callout>
        ) : suppressed ? (
          <Callout tone="held" title="Price being confirmed">
            The offer’s price is not confirmed, so the page shows “Price being confirmed” and no checkout button until the seller resolves it.
          </Callout>
        ) : null}
        <StatTiles
          tiles={[
            { label: 'Sessions', value: funnel.sessions, evidence: funnel.labels.sessions },
            { label: 'Checkout starts', value: funnel.checkoutStarts, evidence: funnel.labels.checkoutStarts },
            { label: 'Sample clicks', value: funnel.sampleClicks, evidence: funnel.labels.sampleClicks },
          ]}
        />
        <Card title="Page">
          <KeyValueRows
            rows={[
              { label: 'Offer', value: offer ? `${offer.title} (v${offer.versionNo})` : null },
              { label: 'Price', value: offer && !suppressed && offer.priceMinor !== null ? <Money minor={offer.priceMinor} currency={offer.currency} /> : 'Being confirmed' },
              { label: 'Live version', value: current ? `${current.label} · ${current.content.headline}` : null },
              { label: 'Rollback version', value: previous ? `${previous.label} · ${previous.content.headline}` : null },
              { label: 'Tracked links', value: detail.linkCount },
            ]}
          />
          {isOwner && previous ? (
            <div className="mt-4">
              <ConfirmButton
                action={rollbackPageAction.bind(null, page.id)}
                title={`Go back to version ${previous.label}?`}
                body="Visitors see the earlier version again right away. A running page test on this page is paused."
                confirmLabel="Roll back"
                variant="secondary"
                icon="swap"
              >
                Roll back to {previous.label}
              </ConfirmButton>
            </div>
          ) : null}
        </Card>

        <Card title="Versions" padded={false}>
          <DataTable caption="Versions of this page" columns={columns} rows={versions} rowKey={(v) => v.id} />
        </Card>

        {preview ? (
          <Card title={`Preview: version ${preview.label}`} id="preview">
            <VersionPreview content={preview.content} priceLine={priceLine} />
          </Card>
        ) : null}

        {canEdit && page.status !== 'archived' ? (
          <Card title="New version" eyebrow="Edits never change a saved version">
            <ActionForm action={addVersionAction} successMessage="Draft version saved. Preview it, then publish or test it." aria-label="Save a new version">
              <input type="hidden" name="landingPageId" value={page.id} />
              <ContentFields initial={current?.content ?? versions[0]?.content} samples={samples} />
              <div className="mt-4">
                <SubmitButton icon="plus" pendingLabel="Saving…">
                  Save as new draft
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : null}
      </div>
    </>
  );
}
