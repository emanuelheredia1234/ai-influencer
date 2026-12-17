import { formatMoney } from '@/lib/money';
import type { PresenterGeneration } from '@/server/creative';
import { ActionForm, Callout, Card, Chip, ConfirmButton, DataTable, KeyValueRows, SubmitButton, TextField, Timestamp, type Column } from '@/ui';
import { COST_BASIS, GENERATION_STATUS, PROVIDER_LABEL, purposeLabel } from '../_parts/labels';
import { confirmCreatedAction, resolveGenerationAction } from './actions';

/** The cost of one step: settled with its basis, or what is reserved while it runs. */
export function GenerationCost({ g, currency }: { g: PresenterGeneration; currency: string }) {
  if (g.actualMinor !== null && g.costBasis) {
    const basis = COST_BASIS[g.costBasis];
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span className="num whitespace-nowrap">{formatMoney(g.actualMinor, currency)}</span>
        <Chip tone={g.costBasis === 'billed' ? 'done' : g.costBasis === 'unbilled_estimate' ? 'review' : 'neutral'} title={basis?.meaning}>
          {basis?.label ?? g.costBasis}
        </Chip>
      </span>
    );
  }
  if (g.status === 'cancelled' || (g.status === 'failed' && g.actualMinor === 0)) return <span className="num whitespace-nowrap">{formatMoney(0, currency)}</span>;
  return (
    <span className="whitespace-nowrap text-slate">
      up to <span className="num">{formatMoney(g.quotedMinor, currency)}</span>
    </span>
  );
}

/** Every provider request of a revision: what it made, its status and its cost. */
export function GenerationHistory({ generations, currency, timeZone }: { generations: PresenterGeneration[]; currency: string; timeZone: string }) {
  const columns: Column<PresenterGeneration>[] = [
    { key: 'step', header: 'Step', primary: true, cell: (g) => `${purposeLabel(g)}, attempt ${g.attemptNo}` },
    { key: 'status', header: 'Status', cell: (g) => <Chip tone={GENERATION_STATUS[g.status].tone}>{GENERATION_STATUS[g.status].label}</Chip> },
    { key: 'service', header: 'Service', cell: (g) => PROVIDER_LABEL[g.provider] },
    { key: 'cost', header: 'Cost', cell: (g) => <GenerationCost g={g} currency={currency} /> },
    { key: 'when', header: 'Asked', cell: (g) => <Timestamp at={g.createdAt} timeZone={timeZone} /> },
    { key: 'error', header: 'Note', long: true, cell: (g) => g.error },
  ];
  return (
    <Card title="Steps and costs" eyebrow="Every request to the service, quoted and reserved first" padded={false}>
      <DataTable caption="Presenter steps and their costs" columns={columns} rows={generations} rowKey={(g) => g.id} empty="Nothing was asked of a service for this revision yet." />
    </Card>
  );
}

/**
 * Paid requests whose answer was lost: they are never sent again on their own. The owner checks
 * the provider's console and says what happened; until then the quoted maximum stays reserved.
 */
export function UnknownGenerations({
  presenterId,
  generations,
  focus,
  isOwner,
  currency,
  timeZone,
}: {
  presenterId: string;
  generations: PresenterGeneration[];
  focus: string | null;
  isOwner: boolean;
  currency: string;
  timeZone: string;
}) {
  if (generations.length === 0) return null;
  return (
    <Card title="A paid request may exist" eyebrow="Needs the owner" id="unknown">
      <div className="space-y-4">
        <p className="text-[0.9375rem] leading-6 text-slate">
          The service took these requests, and the answer was lost. They are never sent again on their own, so nothing is paid twice. Check the service&rsquo;s console for a request sent at
          that time, then say what you found.
        </p>
        {generations.map((g) => {
          const service = PROVIDER_LABEL[g.provider];
          return (
            <section
              key={g.id}
              id={`generation-${g.id}`}
              aria-label={`${purposeLabel(g)}, attempt ${g.attemptNo}`}
              className={focus === g.id ? 'rounded-lg border-2 border-violet p-3' : 'rounded-lg border border-line p-3'}
            >
              <KeyValueRows
                rows={[
                  { label: 'Step', value: `${purposeLabel(g)}, attempt ${g.attemptNo}` },
                  { label: 'Service', value: service },
                  { label: 'Sent', value: <Timestamp at={g.submitStartedAt} timeZone={timeZone} /> },
                  { label: 'Request id', value: g.providerRequestId ? <span className="num break-all">{g.providerRequestId}</span> : null, hint: g.providerRequestId ? null : 'The service’s answer never arrived, so the id is not known here.' },
                  { label: 'Reserved', value: <span className="num">{formatMoney(g.quotedMinor, currency)}</span>, hint: 'Stays reserved until you resolve it.' },
                  { label: 'What happened', value: g.error },
                ]}
              />
              {isOwner ? (
                <div className="mt-3 space-y-3">
                  <div className="flex flex-wrap gap-2">
                    <ConfirmButton
                      action={resolveGenerationAction.bind(null, presenterId, g.id, 'not_created')}
                      title="It was not created?"
                      body={`Only say so after checking the ${service} console. The reservation (${formatMoney(g.quotedMinor, currency)}) is released; a new attempt gets a new key.`}
                      confirmLabel="It was not created"
                      variant="secondary"
                      size="sm"
                    >
                      It was not created
                    </ConfirmButton>
                    <ConfirmButton
                      action={resolveGenerationAction.bind(null, presenterId, g.id, 'keep_cost')}
                      title="Keep the quoted cost?"
                      body={`The step is closed and ${formatMoney(g.quotedMinor, currency)} is kept as its cost (an unbilled estimate), whatever the service charged.`}
                      confirmLabel="Keep the cost"
                      variant="quiet"
                      size="sm"
                    >
                      Keep the quoted cost
                    </ConfirmButton>
                  </div>
                  <ActionForm action={confirmCreatedAction} aria-label={`It was created: ${purposeLabel(g)}`} className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <input type="hidden" name="presenterId" value={presenterId} />
                    <input type="hidden" name="generationId" value={g.id} />
                    <TextField name="providerRequestId" label="It was created: request id" defaultValue={g.providerRequestId ?? ''} maxLength={128} className="sm:flex-1" hint="The studio checks it again and collects the result." />
                    <div>
                      <SubmitButton size="sm" variant="secondary" pendingLabel="Checking…">
                        Check this request
                      </SubmitButton>
                    </div>
                  </ActionForm>
                </div>
              ) : (
                <Callout tone="info" className="mt-3">
                  The owner resolves it.
                </Callout>
              )}
            </section>
          );
        })}
      </div>
    </Card>
  );
}
