import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getMockCheckout } from "@/server/commerce";
import { getOptionalCtx } from "@/server/core";
import {
  ActionForm,
  Callout,
  Card,
  KeyValueRows,
  LinkButton,
  Money,
  SubmitButton,
  TextField,
  Timestamp,
} from "@/ui";
import { PublicFrame } from "../../../order/_components/public-frame";
import { cancelAction, failAction, payAction } from "./actions";

export const metadata: Metadata = {
  title: "Test checkout",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

/**
 * The mock payment provider's hosted page. It stands in for Stripe Checkout when no Stripe key
 * is configured (and always in the sample workspace). No money moves here.
 */
export default async function MockCheckoutPage({
  params,
}: {
  params: Promise<{ orderId: string }>;
}) {
  const { orderId } = await params;
  const viewer = await getOptionalCtx();
  const checkout = await getMockCheckout(orderId, {
    viewer: { workspaceId: viewer?.workspaceId ?? null, role: viewer?.actor.role ?? null },
  });
  if (!checkout) notFound();
  const tz = checkout.workspace.timezone;
  const open = checkout.sessionStatus === "open" && checkout.payment !== "paid";

  return (
    <PublicFrame
      sellerName={checkout.workspace.name}
      isDemo={checkout.workspace.isDemo}
      isTest
      testLabel="TEST CHECKOUT"
    >
      <div
        role="note"
        className="mb-5 rounded-xl border border-review-line bg-review-tint px-4 py-3 text-sm leading-5 text-ink"
      >
        <span className="eyebrow mr-2 rounded bg-review px-1.5 text-white">
          Test checkout
        </span>
        This is a simulated payment page. No card is charged and no money moves.
      </div>
      <p className="eyebrow text-slate">Order {checkout.orderNumber}</p>
      <h1 className="mt-1 font-display text-2xl font-semibold leading-8 text-ink">
        {checkout.productName}
      </h1>
      <p className="mt-1 font-display text-3xl font-semibold text-ink">
        <Money minor={checkout.amountMinor} currency={checkout.currency} />
      </p>

      <div className="mt-5 space-y-4">
        {checkout.payment === "paid" ? (
          <Callout
            tone="success"
            title="This test payment went through"
            action={
              <LinkButton href={checkout.successUrl}>
                Go to the order page
              </LinkButton>
            }
          />
        ) : !open ? (
          <Callout
            tone="info"
            title="This test checkout is closed"
            action={
              <LinkButton href={checkout.cancelUrl} variant="secondary">
                Back to the product page
              </LinkButton>
            }
          >
            No payment was taken. Start again from the product page.
          </Callout>
        ) : (
          <>
            {checkout.payment === "failed" ? (
              <Callout
                tone="held"
                title={`The test card was declined${checkout.failures > 1 ? ` (${checkout.failures} times)` : ""}`}
              >
                Nothing was charged. Try again: the order waits until it is paid
                or the checkout closes.
              </Callout>
            ) : null}
            {!checkout.payAllowed ? (
              <Callout tone="info" title="This shop is not taking payments yet">
                The seller has not connected a payment provider. Only a
                signed-in owner or editor of the shop can complete a simulated
                payment here.
              </Callout>
            ) : (
              <Card title="Pay (simulated)">
                <ActionForm
                  action={payAction.bind(null, checkout.orderId)}
                  aria-label="Simulate a successful payment"
                >
                  <TextField
                    name="email"
                    type="email"
                    label="Email for the receipt"
                    optional
                    hint="Where the download email goes. In a test it is kept in the test outbox, not sent."
                    autoComplete="email"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                  <div>
                    <SubmitButton icon="check" pendingLabel="Paying…">
                      Pay{" "}
                      <Money
                        minor={checkout.amountMinor}
                        currency={checkout.currency}
                      />
                    </SubmitButton>
                  </div>
                </ActionForm>
              </Card>
            )}
            <Card title="Other test outcomes">
              <div className="flex flex-col gap-3 sm:flex-row">
                <ActionForm
                  action={failAction.bind(null, checkout.orderId)}
                  aria-label="Simulate a declined card"
                  className="flex-1"
                >
                  <SubmitButton variant="secondary" pendingLabel="Declining…">
                    Fail: card declined
                  </SubmitButton>
                </ActionForm>
                <ActionForm
                  action={cancelAction.bind(null, checkout.orderId)}
                  aria-label="Leave without paying"
                  className="flex-1"
                >
                  <SubmitButton variant="quiet" pendingLabel="Cancelling…">
                    Cancel and go back
                  </SubmitButton>
                </ActionForm>
              </div>
            </Card>
          </>
        )}
        <Card title="Checkout details">
          <KeyValueRows
            rows={[
              {
                label: "Order",
                value: <span className="num">{checkout.orderNumber}</span>,
              },
              {
                label: "Closes",
                value: <Timestamp at={checkout.expiresAt} timeZone={tz} />,
              },
            ]}
          />
        </Card>
      </div>
    </PublicFrame>
  );
}
