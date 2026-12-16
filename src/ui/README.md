# src/ui: the design system

Import everything from `@/ui`. Tokens, fonts and the few global classes live in
`src/app/globals.css`. Run the app in development and open `/ui-kit` to see every component
with sample data, at any width.

Rules that hold everywhere:

- **Mobile first.** Check each page at 360 px. Nothing may scroll sideways except a
  `DataTable mobile="scroll"` inside its own card.
- **A missing number is a dash, never 0.** `Money`, `DataTable`, `StatTiles`, `KeyValueRows`
  and `Timestamp` render `null` / `undefined` as "—". Pass `null`, not `0`, when you do not know.
- **Money is integer minor units** plus a currency: `<Money minor={1200} currency="USD" />`.
- **Times are shown in the workspace time zone:**
  `<Timestamp at={row.createdAt} timeZone={ctx.workspace.settings.timezone} />`.
- **Copy is plain and specific.** Say what happened and what the owner can do next.
- Components are server-safe unless their file starts with `'use client'` (the fields,
  `ActionForm`, `SubmitButton`, `ConfirmButton`, `CopyButton`). Client components never import
  from `@/server` or `@/db` (types only).

## Page skeleton

Every console page is a server component under `src/app/(studio)/app/…`. In the examples,
`listOrders` and `updateOfferPrice` stand for your own domain's functions.

```tsx
import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { listOrders } from '@/server/commerce';
import { Card, DataTable, EmptyState, Money, PageHeader, Pagination, StatusChip, Timestamp, type Column } from '@/ui';

export const metadata: Metadata = { title: 'Orders' };

export default async function OrdersPage() {
  const ctx = await getPageCtx(); // signed-in user + workspace; redirects to /login
  const orders = await listOrders(ctx, { limit: 50 });

  const columns: Column<(typeof orders)[number]>[] = [
    { key: 'ref', header: 'Order', primary: true, cell: (o) => o.reference },
    { key: 'status', header: 'Status', cell: (o) => <StatusChip status={o.status} /> },
    { key: 'amount', header: 'Amount', numeric: true, cell: (o) => <Money minor={o.amountMinor} currency={o.currency} /> },
    { key: 'paid', header: 'Paid', cell: (o) => <Timestamp at={o.paidAt} timeZone={ctx.workspace.settings.timezone} /> },
  ];

  return (
    <>
      <PageHeader eyebrow="Money" title="Orders" description="Every paid order, with or without a known source." />
      <Card padded={false}>
        <DataTable
          caption="Orders"
          columns={columns}
          rows={orders}
          rowKey={(o) => o.id}
          empty={<EmptyState variant="plain" icon="receipt" title="No orders yet">Orders appear after the first paid checkout.</EmptyState>}
        />
        <Pagination shown={orders.length} noun="orders" nextHref={orders.length === 50 ? '/app/orders?limit=100' : null} />
      </Card>
    </>
  );
}
```

- Call `getPageCtx()` in **every page** that reads data. It is shared with the layout through
  React `cache()`, so it costs one session lookup per request. Layouts are not re-run on
  client-side navigation; pages are.
- One `PageHeader` (the only `<h1>`), then `Card`s. Detail pages pass
  `back={{ href, label }}`; sub-sections use link-based `Tabs`.
- `params` and `searchParams` are promises: `const { id } = await params`.
- The shell around the page (sidebar, bottom bar, SAMPLE DATA strip, paused notice, the
  attention badge on Home) is drawn by the layout. After an action that changes any of those,
  call `revalidatePath('/app', 'layout')`.
- A record that is not in this workspace: `notFound()` from `next/navigation`.

## Forms: a Server Action with `runAction`, driven by `ActionForm`

`actions.ts` next to the page:

```ts
'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { parseMoney } from '@/lib/money';
import { getCtx, parseForm, requireRole, runAction, type ActionResult } from '@/server/core';
import { updateOfferPrice } from '@/server/evidence';

const schema = z.object({
  offerId: z.string({ error: 'The offer is missing.' }),
  price: z.string({ error: 'Enter a price.' }).transform((text, ctx) => {
    const minor = parseMoney(text, 'USD');
    if (minor === null || minor < 0) {
      ctx.issues.push({ code: 'custom', message: 'Enter the price as an amount, for example 12.00.', input: text });
      return z.NEVER;
    }
    return minor; // integer minor units from here on
  }),
});

export async function savePriceAction(_previous: ActionResult<{ id: string }> | null, formData: FormData) {
  return runAction(async () => {
    const input = parseForm(schema, formData); // throws ValidationError with fieldErrors
    const ctx = await getCtx();
    requireRole(ctx, 'owner');
    const offer = await updateOfferPrice(ctx, input.offerId, input.price); // one domain call
    revalidatePath('/app/products');
    return { id: offer.id };
  });
}
```

In the page (still a server component):

```tsx
<ActionForm action={savePriceAction} successMessage="Price saved.">
  <input type="hidden" name="offerId" value={offer.id} />
  <MoneyField name="price" label="Price" currency={offer.currency} defaultMinor={offer.priceMinor} hint="What the checkout charges." />
  <SubmitButton pendingLabel="Saving…">Save price</SubmitButton>
</ActionForm>
```

- `runAction` turns an `AppError` (validation, permission, a business hold) into
  `{ ok: false, code, message, fieldErrors? }`. `ActionForm` shows `message` above the fields
  and each `fieldErrors[name]` under the field with that `name`, marks it `aria-invalid`,
  moves focus to it, and keeps what was typed. Unexpected errors still throw.
- To navigate after success, call `redirect()` inside `runAction`; it passes through.
- To show what the action returned (a new link, a code), put a small client component inside
  the form and read `useActionResult<T>()`. Working example:
  `src/app/(studio)/app/settings/members/` (`page.tsx`, `actions.ts`, `invite-result.tsx`).
- Anything destructive or outward-facing (delete, revoke, publish, send, charge) goes through
  `ConfirmButton` with a bound action: `action={revokeInviteAction.bind(null, invite.id)}`.
- Server Actions accept small bodies only. Upload files to a route handler, not to an action.

## Tables

`DataTable` is one real `<table>`. In the default `mobile="stack"` it turns each row into a
block of "label … value" lines when its own box is narrower than 35rem (a container query, so
it also stacks in a narrow column). Column options: `primary` (the row's name, becomes the row
header and the block's heading), `numeric` (right-aligned mono digits), `long` (a sentence:
stacked, the text goes under its label), `actions` (the row's button). Use `mobile="scroll"`
for tables that are read across, such as a funnel or a ledger; they scroll inside their card.
`footer` adds total rows. Put the table in `<Card padded={false}>`.

## Chips and evidence labels

- `<StatusChip status={row.status} />` maps any status stored in the database to a chip:
  HELD (red: stopped, needs a person), REVIEW (amber: waiting for a decision), DONE (mint:
  finished or in good standing), neutral (in progress or put away). The map is
  `STATUS_TONES` in `chip.tsx`; a test fails when the schema gains a status it does not list.
  An unknown value gets a neutral chip. Use `<Chip tone="held">…</Chip>` for labels that are
  not stored statuses.
- `<EvidenceLabel kind={metric.label} />` says how a number was obtained: observed,
  self-reported, modeled or unknown (the `EvidenceLabel` type in `@/db/types`). Put one next to
  every metric that is not plainly a ledger fact; `StatTiles` takes it as `evidence`.

## Everything else

`Eyebrow`, `DarkPanel`, `StatTiles`, `Callout` (info, warning, held, success), `BarRow`,
`Meter` (budget bar), `KeyValueRows`, `NumberedSteps`, `Stepper` (pipeline progress),
`EmptyState`, `TextField`, `TextArea`, `Select`, `Checkbox`, `FileField`, `SampleBanner`,
`Tabs`, `CopyButton`, `Pagination`, `Skeleton` / `PageSkeleton`, `Button` / `LinkButton`
(primary, secondary, quiet, danger; `pending`), `Icon` (names in `ICON_NAMES`). Each
component's props are documented in its file.
