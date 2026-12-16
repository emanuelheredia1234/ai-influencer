import Link from 'next/link';
import type { Ctx } from '@/server/core';
import { describeLocator, type ProductRecord } from '@/server/evidence';
import { Callout, Card, Chip, KeyValueRows, Money, StatusChip, Timestamp } from '@/ui';
import { HEALTH_LABEL, KIND_LABEL } from '../_lib';

const DEST_LABEL = { ok: 'Opens', changed: 'Changed since review', failed: 'Check failed', unchecked: 'Not checked yet', missing: 'Not added' } as const;
const CHECKOUT_LABEL = { ok: 'Price read', price_mismatch: 'Price mismatch', failed: 'Check failed', unchecked: 'No price found', missing: 'Not added' } as const;
const DEST_TONE = { ok: 'done', changed: 'review', failed: 'held', unchecked: 'neutral', missing: 'neutral', price_mismatch: 'held' } as const;

/** The product record (REQUIREMENTS L3). */
export function RecordTab({ ctx, record }: { ctx: Ctx; record: ProductRecord }) {
  const tz = ctx.workspace.settings.timezone;
  const { product, currentOffer } = record;
  const failed = record.sources.filter((s) => s.source.status === 'failed');
  return (
    <div className="space-y-4">
      {record.openConflicts.length > 0 ? (
        <Callout tone="held" title="Price copy is suppressed" action={<Link className="font-semibold text-violet underline" href={`/app/products/${product.id}?tab=conflicts`}>Review evidence</Link>}>
          The file and the checkout disagree on the price. Drafts that state the price are on hold until you choose.
        </Callout>
      ) : null}
      {failed.length > 0 ? (
        <Callout tone="warning" title="A source check failed">
          {failed.map((s) => `"${s.source.label}": ${s.source.lastError ?? 'unknown error'}`).join(' ')} The last reviewed version stays in use; claims that rely on it are marked stale.
        </Callout>
      ) : null}
      <Card title="Record">
        <KeyValueRows
          rows={[
            { label: 'Status', value: <StatusChip status={record.health} label={HEALTH_LABEL[record.health]} /> },
            { label: 'Owner', value: record.owner },
            { label: 'Kind', value: KIND_LABEL[product.kind] },
            {
              label: 'Sources',
              value: record.sources.length ? `${record.sources.length} (${record.sources.map((s) => s.source.label).join(', ')})` : null,
            },
            {
              label: 'Last successful refresh',
              value: record.lastSuccessfulRefreshAt ? <Timestamp at={record.lastSuccessfulRefreshAt} timeZone={tz} /> : null,
            },
            {
              label: 'Offer',
              value: currentOffer ? (
                <span className="inline-flex flex-wrap items-center gap-2">
                  Version {currentOffer.versionNo} <StatusChip status={currentOffer.status} />
                </span>
              ) : null,
              hint: currentOffer ? null : 'Appears when the sources have been read.',
            },
            {
              label: 'Price',
              value: currentOffer?.priceCopySuppressed ? (
                <Chip tone="held">Suppressed until the conflict is resolved</Chip>
              ) : (
                <Money minor={currentOffer?.priceMinor ?? null} currency={currentOffer?.currency ?? ctx.workspace.settings.currency} />
              ),
              hint: currentOffer?.fieldEvidence.price ? `Source: ${describeLocator(currentOffer.fieldEvidence.price.locator)}` : null,
            },
            {
              label: 'Destination',
              value: (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <Chip tone={DEST_TONE[record.destination.status]}>{DEST_LABEL[record.destination.status]}</Chip>
                  {record.destination.url ? <span className="text-sm text-slate [overflow-wrap:anywhere]">{record.destination.url}</span> : null}
                </span>
              ),
              hint: record.destination.note,
            },
            {
              label: 'Checkout',
              value: (
                <span className="inline-flex flex-wrap items-center gap-2">
                  <Chip tone={DEST_TONE[record.checkout.status]}>{CHECKOUT_LABEL[record.checkout.status]}</Chip>
                  {record.checkout.priceMinor !== null ? <Money minor={record.checkout.priceMinor} currency={record.checkout.currency ?? 'USD'} /> : null}
                </span>
              ),
              hint: record.checkout.note,
            },
          ]}
        />
      </Card>
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Approved claims">
          {record.approvedClaims.length ? (
            <ul className="list-disc space-y-1 pl-5">
              {record.approvedClaims.map((c) => (
                <li key={c.id}>{c.disposition === 'rewrite' && c.rewriteText ? c.rewriteText : c.statement}</li>
              ))}
            </ul>
          ) : (
            <p className="text-slate">None yet. Approve statements on the Claims tab.</p>
          )}
        </Card>
        <Card title="Restricted and stale claims">
          {record.restrictedClaims.length + record.staleClaims.length ? (
            <ul className="space-y-1">
              {record.restrictedClaims.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-2">
                  <StatusChip status="restricted" /> {c.statement}
                </li>
              ))}
              {record.staleClaims.map((c) => (
                <li key={`stale-${c.id}`} className="flex flex-wrap items-center gap-2">
                  <StatusChip status="stale" /> {c.statement}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-slate">None.</p>
          )}
        </Card>
        <Card title="Verified testimonials">
          {record.verifiedTestimonials.length ? (
            <ul className="space-y-1">
              {record.verifiedTestimonials.map((t) => (
                <li key={t.id}>
                  {t.grantor}: {t.allowedUse}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-slate">None on file. Testimonials are rejected until a customer is verified and gives permission.</p>
          )}
        </Card>
        <Card title="Rights">
          {record.rights.length ? (
            <ul className="space-y-1">
              {record.rights.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2">
                  <StatusChip status={r.status} /> {r.subjectType.replace('_', ' ')}: {r.allowedUse}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-slate">No rights recorded. Nothing from the product file may appear in public yet.</p>
          )}
        </Card>
      </div>
    </div>
  );
}
