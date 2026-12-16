import type { Ctx } from '@/server/core';
import { describeLocator, listConflicts, priceLabel, type ProductRecord } from '@/server/evidence';
import { ActionForm, Card, DataTable, EmptyState, MoneyField, StatusChip, SubmitButton, TextField, Timestamp, type Column } from '@/ui';
import { resolveConflictAction, setCheckoutPriceAction } from './actions';

function label(value: string): string {
  const m = /^(\d+) ([A-Z]{3})$/.exec(value);
  return m ? priceLabel(Number(m[1]), m[2]!) : value;
}

/** Conflicts with old and new values and their locators; the owner resolves (E3, F2). */
export async function ConflictsTab({ ctx, record }: { ctx: Ctx; record: ProductRecord }) {
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const productId = record.product.id;
  const all = await listConflicts(ctx, productId);
  const currency = record.currentOffer?.currency ?? ctx.workspace.settings.currency;

  type Row = (typeof all)[number]['values'][number];
  const columns: Column<Row>[] = [
    { key: 'where', header: 'Where', primary: true, cell: (v) => v.label },
    { key: 'value', header: 'Value', numeric: true, cell: (v) => label(v.value) },
    { key: 'loc', header: 'Located at', cell: (v) => (v.locator ? describeLocator(v.locator) : null) },
    { key: 'excerpt', header: 'Excerpt', long: true, cell: (v) => (v.excerpt ? `“${v.excerpt}”` : null) },
  ];

  return (
    <div className="space-y-4">
      {all.length === 0 ? (
        <EmptyState icon="swap" variant="card" title="No conflicts">
          When the file and the checkout disagree on the price, the studio stops price copy and shows both values here.
        </EmptyState>
      ) : null}
      {all.map((conflict) => (
        <Card
          key={conflict.id}
          title={conflict.kind === 'currency_mismatch' ? 'Currency mismatch' : 'Price mismatch'}
          actions={<StatusChip status={conflict.status} />}
        >
          <p className="mb-3 text-sm text-slate">
            Found <Timestamp at={conflict.createdAt} timeZone={tz} />.
            {conflict.status === 'resolved' && conflict.resolution?.chosenValue ? ` Resolved: ${label(conflict.resolution.chosenValue)}.` : ''}
          </p>
          <DataTable caption="Values in conflict" columns={columns} rows={conflict.values} rowKey={(v) => v.label + v.value} />
          {isOwner && conflict.status === 'open' ? (
            <ActionForm action={resolveConflictAction} successMessage="Resolved. A new offer version waits for your approval." aria-label="Resolve the conflict" className="mt-4 space-y-3">
              <input type="hidden" name="productId" value={productId} />
              <input type="hidden" name="conflictId" value={conflict.id} />
              <fieldset className="space-y-2">
                <legend className="font-medium">Which price is correct?</legend>
                {conflict.values.map((v, i) => (
                  <label key={v.value + i} className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
                    <input type="radio" name="chosenValue" value={v.value} defaultChecked={i === conflict.values.length - 1} className="size-5 accent-violet" />
                    <span>
                      {label(v.value)} <span className="text-slate">({v.label})</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <TextField name="note" label="Note" optional />
              <p className="text-sm text-slate">Drafts that stated the old price need a fresh approval; those whose price changes stay on hold until they are regenerated. No render starts.</p>
              <SubmitButton icon="check" pendingLabel="Resolving…">
                Use this price
              </SubmitButton>
            </ActionForm>
          ) : null}
        </Card>
      ))}
      {isOwner ? (
        <Card title="Checkout price">
          <p className="mb-3 text-slate">No checkout page to import? Enter the price the checkout shows. The studio compares it with the file.</p>
          <ActionForm action={setCheckoutPriceAction} successMessage="Checkout price saved and compared." aria-label="Checkout price">
            <input type="hidden" name="productId" value={productId} />
            <input type="hidden" name="currency" value={currency} />
            <MoneyField name="price" label="Price at checkout" currency={currency} required />
            <TextField name="sourceNote" label="Where you saw it" optional hint="For example: checkout preview, Dec 15." />
            <div>
              <SubmitButton variant="secondary" pendingLabel="Comparing…">
                Save and compare
              </SubmitButton>
            </div>
          </ActionForm>
        </Card>
      ) : null}
    </div>
  );
}
