import type { FieldEvidence } from '@/db/types';
import type { Ctx } from '@/server/core';
import { describeLocator, listOfferVersions, type ProductRecord } from '@/server/evidence';
import { Callout, Card, Chip, ConfirmButton, EmptyState, KeyValueRows, Money, StatusChip } from '@/ui';
import { approveOfferAction, extractOfferAction } from './actions';

function Evidence({ ev, labels }: { ev: FieldEvidence | undefined; labels: Map<string, string> }) {
  if (!ev) return <span className="text-slate">No source passage. Treat as a proposal.</span>;
  return (
    <span>
      <span className="num">{labels.get(ev.sourceVersionId) ?? 'Source'}, {describeLocator(ev.locator)}</span>: “{ev.excerpt}”
    </span>
  );
}

/** The current offer with evidence per field (E2) and the version history. */
export async function OfferTab({ ctx, record }: { ctx: Ctx; record: ProductRecord }) {
  const offer = record.currentOffer;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const productId = record.product.id;
  const versions = await listOfferVersions(ctx, productId);
  const labels = new Map<string, string>();
  for (const s of record.sources) {
    for (const v of [s.current, s.reviewed]) if (v) labels.set(v.id, `${s.source.label} v${v.versionNo}`);
  }

  if (!offer) {
    return (
      <EmptyState icon="page" title="No offer yet" action={canEdit && record.sources.length ? <ConfirmButton action={extractOfferAction.bind(null, productId)} title="Draft the offer from the sources?" confirmLabel="Draft offer" variant="secondary">Draft the offer</ConfirmButton> : null}>
        The studio drafts the offer once a product file or page has been read.
      </EmptyState>
    );
  }
  const ev = offer.fieldEvidence;
  return (
    <div className="space-y-4">
      {offer.priceCopySuppressed ? (
        <Callout tone="held" title="Price copy is suppressed">
          No draft may state the price until the conflict is resolved.
        </Callout>
      ) : null}
      <Card
        title={`Offer version ${offer.versionNo}`}
        actions={<StatusChip status={offer.status} />}
      >
        <KeyValueRows
          rows={[
            { label: 'Title', value: offer.title, hint: <Evidence ev={ev.title} labels={labels} /> },
            { label: 'Edition', value: offer.edition ? `Edition ${offer.edition}` : null, hint: offer.edition ? <Evidence ev={ev.edition} labels={labels} /> : null },
            { label: 'Task', value: offer.task || null, hint: offer.task ? <Evidence ev={ev.task} labels={labels} /> : null },
            {
              label: 'Audience',
              value: offer.audience.length ? (
                <ul className="space-y-1">
                  {offer.audience.map((a, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-2">
                      {a.isHypothesis ? <Chip tone="review">Hypothesis</Chip> : <Chip tone="done">Stated</Chip>} {a.text}
                    </li>
                  ))}
                </ul>
              ) : null,
            },
            {
              label: 'Contents',
              value: offer.contents.length ? offer.contents.join(', ') : null,
              hint: offer.contents.length ? <Evidence ev={ev.contents} labels={labels} /> : null,
            },
            {
              label: 'Price',
              value: offer.priceCopySuppressed ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <Money minor={offer.priceMinor} currency={offer.currency} /> <Chip tone="held">Suppressed</Chip>
                </span>
              ) : (
                <Money minor={offer.priceMinor} currency={offer.currency} />
              ),
              hint: offer.priceMinor !== null ? <Evidence ev={ev.price} labels={labels} /> : 'No price found in the sources.',
            },
            { label: 'Renewal terms', value: offer.renewalTerms, hint: offer.renewalTerms ? <Evidence ev={ev.renewalTerms} labels={labels} /> : null },
            { label: 'Objections', value: offer.objections.length ? offer.objections.join(' · ') : null, hint: 'Questions buyers may ask: proposals to answer, not facts.' },
            { label: 'Brand voice', value: offer.brandVoice || null },
            { label: 'Checkout link', value: offer.checkoutUrl, hint: offer.checkoutUrl ? <Evidence ev={ev.checkoutUrl} labels={labels} /> : null },
            {
              label: 'Allowed preview',
              value: offer.allowedPreview.pages.length ? `Pages ${offer.allowedPreview.pages.join(', ')}` : 'None permitted yet',
              hint: offer.allowedPreview.note ?? 'Grant sample pages on the Rights tab.',
            },
          ]}
        />
        <div className="mt-4 flex flex-wrap gap-2">
          {isOwner && offer.status !== 'approved' ? (
            <ConfirmButton
              action={approveOfferAction.bind(null, productId, offer.id)}
              title={`Approve offer version ${offer.versionNo}?`}
              body="Drafts and pages will use these facts. A later change to a field holds only the drafts that rely on it."
              confirmLabel="Approve offer"
              icon="check"
              disabled={offer.priceCopySuppressed}
            >
              Approve offer
            </ConfirmButton>
          ) : null}
          {canEdit ? (
            <ConfirmButton action={extractOfferAction.bind(null, productId)} title="Draft the offer again from the current sources?" body="A new draft is created only if something differs." confirmLabel="Draft again" variant="secondary">
              Draft again
            </ConfirmButton>
          ) : null}
        </div>
      </Card>
      {versions.length > 1 ? (
        <Card title="Versions">
          <ul className="space-y-1">
            {versions.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-2">
                <span className="num">v{v.versionNo}</span> <StatusChip status={v.status} /> <Money minor={v.priceMinor} currency={v.currency} />
                <span className="text-sm text-slate">{v.origin === 'owner' ? 'corrected by the owner' : 'extracted'}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
