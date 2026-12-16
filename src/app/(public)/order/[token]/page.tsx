import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { formatMoney } from '@/lib/money';
import { getPublicOrder } from '@/server/commerce';
import { ActionForm, Callout, Card, KeyValueRows, LinkButton, Money, StatusChip, SubmitButton, Timestamp } from '@/ui';
import { PublicFrame } from '../_components/public-frame';
import { downloadAction } from './actions';

export const metadata: Metadata = { title: 'Your order', robots: { index: false, follow: false }, referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

/**
 * The buyer's order confirmation (REQUIREMENTS O3, O4, O6). Opening or refreshing it checks an
 * unpaid order with the provider; a paid order shows the Download button, which issues a fresh
 * short-lived link each time it is needed.
 */
export default async function OrderConfirmationPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const order = await getPublicOrder(token, { refresh: true });
  if (!order) notFound();
  const tz = order.workspace.timezone;
  const fullyRefunded = order.refundedMinor >= order.amountMinor && order.refundedMinor > 0;

  return (
    <PublicFrame sellerName={order.workspace.name} isDemo={order.workspace.isDemo} isTest={order.isTest}>
      <p className="eyebrow text-slate">Order {order.number}</p>
      <h1 className="mt-1 font-display text-2xl font-semibold leading-8 text-ink">
        {order.status === 'paid'
          ? 'Thank you. Your order is paid.'
          : order.status === 'failed'
            ? 'The payment did not go through'
            : order.status === 'expired' || order.status === 'cancelled'
              ? 'This checkout was closed'
              : 'Waiting for the payment to be confirmed'}
      </h1>

      <div className="mt-5 space-y-4">
        {order.status === 'paid' ? (
          <Card title={order.productName}>
            {order.canDownload ? (
              <ActionForm action={downloadAction.bind(null, token)} aria-label="Download your file">
                <p className="text-[0.9375rem] leading-6 text-slate">
                  Press Download to get your file. Each link works for a short time; come back to this page whenever you need a new one.
                </p>
                <div>
                  <SubmitButton icon="download" pendingLabel="Preparing your link…">
                    Download
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : order.withheldReason ? (
              <Callout tone="held" title="Test payment: no file is delivered">
                {order.withheldReason}
              </Callout>
            ) : (
              <Callout tone="warning" title="Your file is being prepared">
                The seller has been told. Come back to this page later; your purchase is recorded and nothing else is needed from you.
              </Callout>
            )}
            {fullyRefunded ? (
              <Callout tone="info" className="mt-4" title="This order was refunded">
                {formatMoney(order.refundedMinor, order.currency)} was returned to you.
              </Callout>
            ) : null}
          </Card>
        ) : order.status === 'failed' ? (
          <Callout
            tone="held"
            title="Nothing was charged and nothing was delivered"
            action={order.retryUrl ? <LinkButton href={order.retryUrl}>Try the payment again</LinkButton> : undefined}
          >
            Your bank or card declined the payment. You can try again with the same or another card.
          </Callout>
        ) : order.status === 'expired' || order.status === 'cancelled' ? (
          <Callout tone="info" title="No payment was taken">
            Go back to the product page to start a new checkout.
          </Callout>
        ) : (
          <Callout
            tone="info"
            title="This usually takes a few seconds"
            action={
              <div className="flex flex-wrap gap-2">
                <LinkButton href={`/order/${token}`} variant="secondary">
                  Check again
                </LinkButton>
                {order.retryUrl ? (
                  <LinkButton href={order.retryUrl} variant="quiet">
                    Return to checkout
                  </LinkButton>
                ) : null}
              </div>
            }
          >
            Some payments take a while to clear. Your file appears here as soon as the payment is confirmed. You can close this page; the
            link in your confirmation email brings you back.
          </Callout>
        )}

        <Card title="Order details">
          <KeyValueRows
            rows={[
              { label: 'Order', value: <span className="num">{order.number}</span> },
              { label: 'Product', value: order.productName },
              { label: 'Amount', value: <Money minor={order.amountMinor} currency={order.currency} /> },
              ...(order.refundedMinor > 0 ? [{ label: 'Refunded', value: <Money minor={order.refundedMinor} currency={order.currency} /> }] : []),
              { label: 'Status', value: <StatusChip status={order.status} /> },
              { label: 'Paid', value: order.paidAt ? <Timestamp at={order.paidAt} timeZone={tz} /> : null },
            ]}
          />
        </Card>
      </div>
    </PublicFrame>
  );
}
