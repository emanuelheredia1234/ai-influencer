import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney, minorUnitDigits, parseMoney } from '@/lib/money';
import { getOrder, getOrderTrace, refundableMinor, type TraceEntry } from '@/server/commerce';
import {
  Callout,
  Card,
  Chip,
  ConfirmButton,
  DataTable,
  EvidenceLabel,
  KeyValueRows,
  LinkButton,
  Money,
  PageHeader,
  StatTiles,
  StatusChip,
  Timestamp,
  type Column,
} from '@/ui';
import { reconcileOrderAction, refundOrderAction, reissueDeliveryAction } from './actions';

export const metadata: Metadata = { title: 'Order' };

const TRACE_LABEL: Record<TraceEntry['kind'], string> = {
  activity: 'Activity',
  payment_event: 'Provider event',
  entitlement: 'Access',
  delivery: 'Delivery',
  refund: 'Refund',
  dispute: 'Dispute',
  attribution: 'Attribution',
  ledger: 'Ledger',
};

/** One order and its full event history (REQUIREMENTS T1 "Inspect event history"). */
export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getPageCtx();
  const { id } = await params;
  const query = await searchParams;
  if (!/^ord_[a-z2-7]{16}$/.test(id)) notFound();
  const detail = await getOrder(ctx, id);
  if (!detail) notFound();
  const trace = await getOrderTrace(ctx, id);
  const { order } = detail;
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const paid = order.status === 'paid';
  const { refundableMinor: refundable } = paid && isOwner ? await refundableMinor(ctx, id) : { refundableMinor: 0 };

  // Refund in two steps without client code: choose the amount (GET), then confirm.
  const rawRefund = Array.isArray(query.refund) ? query.refund[0] : query.refund;
  const requested = rawRefund ? parseMoney(rawRefund, order.currency) : null;
  const refundAmount = requested !== null && requested > 0 && requested <= refundable ? requested : null;
  const refundInvalid = rawRefund !== undefined && refundAmount === null;
  // Derived from what is already refunded: confirming the same review twice (a second click, the
  // back button, a stale tab) is one refund; after it the refunded total changes, so the key does.
  const requestKey = `refund-${order.refundedMinor}-${refundAmount ?? 0}`;
  const rawRefunded = Array.isArray(query.refunded) ? query.refunded[0] : query.refunded;
  const refundedNow = rawRefunded && /^\d{1,12}$/.test(rawRefunded) ? Number(rawRefunded) : null;

  const traceColumns: Column<TraceEntry>[] = [
    { key: 'when', header: 'When', cell: (t) => <Timestamp at={t.at} timeZone={tz} /> },
    { key: 'kind', header: 'Record', cell: (t) => <Chip tone={t.kind === 'payment_event' ? 'review' : t.kind === 'refund' || t.kind === 'dispute' ? 'held' : 'neutral'}>{TRACE_LABEL[t.kind]}</Chip> },
    { key: 'what', header: 'What happened', primary: true, long: true, cell: (t) => t.title },
    { key: 'detail', header: 'Detail', long: true, cell: (t) => (t.detail ? <span className="num text-sm text-slate [overflow-wrap:anywhere]">{t.detail}</span> : null) },
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/orders', label: 'Orders' }}
        eyebrow={order.isTest ? 'Order · test payment' : 'Order'}
        title={<span className="num">{order.number}</span>}
        chip={<StatusChip status={order.status} />}
        description={detail.productName ?? undefined}
      />
      <div className="space-y-4">
        {refundedNow !== null && isOwner ? (
          <Callout tone="success" title={`Refunded ${formatMoney(refundedNow, order.currency)}`}>
            The refund was sent. Refunded in total: {formatMoney(order.refundedMinor, order.currency)}. It may take a moment to show
            here if the provider confirms it later.
          </Callout>
        ) : null}
        {order.failureReason && !paid ? (
          <Callout tone="held" title="The payment was not accepted">
            {order.failureReason === 'payment_declined'
              ? 'The buyer’s payment was declined. Nothing was delivered; the checkout stays open for another try.'
              : `The provider’s payment does not match this order (${order.failureReason.replace('_', ' ')}). Nothing was delivered. Check it with the provider.`}
          </Callout>
        ) : null}

        <StatTiles
          tiles={[
            { label: 'Amount', value: <Money minor={order.amountMinor} currency={order.currency} />, evidence: 'observed', tone: 'dark' },
            { label: 'Refunded', value: paid ? <Money minor={order.refundedMinor} currency={order.currency} /> : null, evidence: paid ? 'observed' : undefined },
            { label: 'Net after refunds', value: paid ? <Money minor={detail.netMinor} currency={order.currency} /> : null, hint: 'Before fees', evidence: paid ? 'observed' : undefined },
            {
              label: 'Processing fee',
              value: order.feeMinor !== null ? <Money minor={order.feeMinor} currency={order.currency} /> : null,
              evidence: order.feeMinor !== null ? order.feeLabel : 'unknown',
            },
          ]}
        />

        <Card title="Order">
          <KeyValueRows
            rows={[
              { label: 'Product', value: detail.productName },
              { label: 'Started', value: <Timestamp at={order.createdAt} timeZone={tz} /> },
              { label: 'Paid', value: order.paidAt ? <Timestamp at={order.paidAt} timeZone={tz} /> : null, hint: paid ? 'Refunds never change this time.' : undefined },
              {
                label: 'Source',
                value:
                  detail.source.status === 'linked' ? (
                    <span>
                      Link <span className="num">{detail.source.linkCode ?? detail.source.linkId}</span> <EvidenceLabel kind={detail.source.label} />
                    </span>
                  ) : detail.source.status === 'unlinked' ? (
                    <span>
                      Unknown <EvidenceLabel kind="unknown" />
                    </span>
                  ) : null,
                hint: detail.source.reason ?? undefined,
              },
              { label: 'Buyer', value: order.customerEmailMasked, hint: order.customerEmailMasked ? 'Shown masked. Used only to deliver the purchase.' : undefined },
              { label: 'Analytics consent', value: order.consentState === 'unset' ? 'Not answered' : order.consentState === 'granted' ? 'Granted' : 'Declined' },
              { label: 'Provider', value: order.provider === 'mock' ? 'Mock checkout (test)' : order.isTest ? 'Stripe (test mode)' : 'Stripe' },
              { label: 'Provider reference', value: order.providerPaymentId ?? order.providerSessionId ? <span className="num [overflow-wrap:anywhere]">{order.providerPaymentId ?? order.providerSessionId}</span> : null },
              { label: 'Disputed', value: order.disputed ? <Chip tone="held">Open dispute</Chip> : 'No' },
            ]}
          />
        </Card>

        {canEdit ? (
          <Card title="Actions">
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
              {paid ? (
                <ConfirmButton
                  action={reissueDeliveryAction.bind(null, order.id)}
                  title={`Send order ${order.number} again?`}
                  body="The buyer gets a new delivery email with the link to their order page. This is not a new sale and charges nothing."
                  confirmLabel="Send delivery again"
                  icon="send"
                >
                  Reissue delivery
                </ConfirmButton>
              ) : null}
              {order.providerSessionId ? (
                <ConfirmButton
                  action={reconcileOrderAction.bind(null, order.id)}
                  title="Check this order with the payment provider?"
                  body="The studio reads the provider’s current state and brings the order up to date. Repeating it changes nothing."
                  confirmLabel="Check now"
                  variant="quiet"
                  icon="swap"
                >
                  Check with provider
                </ConfirmButton>
              ) : null}
            </div>
          </Card>
        ) : null}

        {isOwner && paid ? (
          <Card title="Refund" eyebrow="Owner">
            {refundable === 0 ? (
              <p className="text-[0.9375rem] leading-6 text-slate">This order has been refunded in full.</p>
            ) : refundAmount !== null ? (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <ConfirmButton
                  action={refundOrderAction.bind(null, order.id, refundAmount, requestKey)}
                  title={`Refund ${formatMoney(refundAmount, order.currency)} of order ${order.number}?`}
                  body={`The money goes back to the buyer through ${order.provider === 'mock' ? 'the test provider' : 'Stripe'}. A refund cannot be undone. The sale stays in the ledger with the refund next to it.`}
                  confirmLabel={`Refund ${formatMoney(refundAmount, order.currency)}`}
                  confirmVariant="danger"
                  variant="danger"
                >
                  Refund {formatMoney(refundAmount, order.currency)}
                </ConfirmButton>
                <LinkButton href={`/app/orders/${order.id}`} variant="quiet">
                  Choose another amount
                </LinkButton>
              </div>
            ) : (
              <form method="get" className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium text-ink">
                  Amount to refund ({order.currency})
                  <input
                    name="refund"
                    inputMode="decimal"
                    defaultValue={(refundable / 10 ** minorUnitDigits(order.currency)).toFixed(minorUnitDigits(order.currency))}
                    aria-invalid={refundInvalid || undefined}
                    className="h-11 rounded-lg border border-line bg-white px-3 text-[0.9375rem] text-ink"
                  />
                  <span className="text-sm font-normal text-slate">
                    {refundInvalid ? 'Enter an amount between 0.01 and ' : 'Up to '}
                    {formatMoney(refundable, order.currency)}.
                  </span>
                </label>
                <button type="submit" className="h-11 rounded-lg border border-line bg-white px-4 text-sm font-semibold text-ink hover:bg-mist">
                  Review refund
                </button>
              </form>
            )}
          </Card>
        ) : null}

        <Card title="Inspect event history" eyebrow="Trace by order ID" padded={false}>
          <p className="px-4 pt-3 text-sm leading-5 text-slate sm:px-5">
            Every step for <span className="num">{order.id}</span>, oldest first: provider events (repeats counted, applied once), state changes,
            access, deliveries, refunds, attribution and ledger entries.
          </p>
          <DataTable caption={`Event history of order ${order.number}`} columns={traceColumns} rows={trace} rowKey={(t) => `${t.kind}:${t.refId}`} empty="Nothing has happened yet." />
        </Card>
      </div>
    </>
  );
}
