import type { Ctx } from '@/server/core';
import { NO_CHECKOUT_NOTE, type ConceptCard as CardData } from '@/server/creation';
import {
  ActionForm,
  Callout,
  Card,
  Chip,
  ConfirmButton,
  CopyButton,
  EvidenceLabel,
  KeyValueRows,
  LinkButton,
  Money,
  MoneyField,
  Select,
  StatTiles,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
  Checkbox,
  Timestamp,
} from '@/ui';
import {
  addAlternativeAction,
  addNoteAction,
  approveOfferAction,
  buildSampleAction,
  markSoftwareAction,
  releaseOfferAction,
  updateConceptAction,
} from '../actions';

const NOTE_OPTIONS = [
  { value: 'stopped_halfway', label: 'Someone who stopped halfway' },
  { value: 'interview', label: 'Interview' },
];

const STAGE_LABEL: Record<CardData['concept']['stage'], string> = {
  collect: 'Collecting requests',
  choose: 'Choosing a problem',
  sample: 'Making a sample',
  test: 'Testing demand',
  release: 'Releasing the offer',
  released: 'Released',
};

export function ConceptCard({ card, ctx, baseUrl }: { card: CardData; ctx: Ctx; baseUrl: string }) {
  const { concept, product, sample, demand, offer } = card;
  const role = ctx.actor.role;
  const canEdit = role === 'owner' || role === 'editor';
  const isOwner = role === 'owner';
  const timeZone = ctx.workspace.settings.timezone;
  const released = concept.stage === 'released';
  const sampleUrl = sample ? `${baseUrl}/s/${sample.slug}` : null;

  return (
    <Card
      id={`concept-${concept.id}`}
      eyebrow={`Concept — ${concept.validation.toUpperCase()}`}
      title={<span className="[overflow-wrap:anywhere]">{product.name}</span>}
      actions={<StatusChip status={concept.validation} />}
    >
      <div className="space-y-5">
        <p className="text-sm text-slate">
          {STAGE_LABEL[concept.stage]} · {card.route === 'software' ? 'Software route' : 'Worksheet route'}
        </p>

        <KeyValueRows
          rows={[
            { label: 'Problem', value: concept.problem || null },
            {
              label: 'Public alternatives',
              value:
                concept.alternatives.length > 0 ? (
                  <ul className="space-y-1">
                    {concept.alternatives.map((a, i) => (
                      <li key={i} className="[overflow-wrap:anywhere]">
                        <span className="font-medium">{a.name}</span>
                        {a.note ? <span className="text-slate">: {a.note}</span> : null}
                        {a.url ? (
                          <>
                            {' '}
                            <a href={a.url} className="text-violet underline" rel="noreferrer nofollow" target="_blank">
                              link
                            </a>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  'None entered yet. Add the free and paid options people use today.'
                ),
              hint: 'Entered by a person, not proposed by the model.',
            },
            {
              label: 'Repeated requests',
              value: (
                <span className="inline-flex items-center gap-2">
                  <span className="num">{card.repeatedRequests}</span>
                  <EvidenceLabel kind="observed" />
                </span>
              ),
            },
            {
              label: 'Sample question',
              value: (
                <span>
                  {concept.sampleQuestion} <Chip tone="review">Hypothetical</Chip>
                </span>
              ),
              hint: 'A question to ask, not evidence of demand.',
            },
            { label: 'Planned sample', value: concept.sampleDescription || null },
            { label: 'Missing feature to show', value: concept.missingFeature || null },
            { label: 'Decision rule', value: concept.decisionRule || null },
          ]}
        />

        {released ? null : (
          <Callout tone="warning" title={NO_CHECKOUT_NOTE}>
            {concept.termsReviewed && concept.deliveryReviewed
              ? 'Terms and delivery were reviewed. The offer is waiting for approval.'
              : 'Nothing can be bought until the owner reviews the terms and delivery and approves the offer.'}
          </Callout>
        )}

        {card.measurement ? (
          <Callout tone="info" title="Software route">
            {card.measurement.demo} {card.measurement.rule}
          </Callout>
        ) : null}

        {canEdit && !released ? (
          <details className="rounded-xl border border-line px-4 py-2">
            <summary className="min-h-11 cursor-pointer py-2 font-medium text-ink">Edit the card or add an alternative</summary>
            <div className="space-y-6 pb-3 pt-2">
              <ActionForm action={addAlternativeAction.bind(null, concept.id)} resetOnSuccess successMessage="Alternative added." aria-label="Add a public alternative">
                <TextField name="name" label="Alternative" hint="A free template, an app, a store calculator…" required />
                <TextField name="note" label="What it does or misses" optional />
                <TextField name="url" type="url" label="Link" optional inputMode="url" autoCapitalize="none" spellCheck={false} />
                <div>
                  <SubmitButton variant="secondary" pendingLabel="Adding…">
                    Add alternative
                  </SubmitButton>
                </div>
              </ActionForm>
              <ActionForm action={updateConceptAction.bind(null, concept.id)} successMessage="Card saved." aria-label="Edit the concept card">
                <TextArea name="problem" label="Problem" defaultValue={concept.problem} rows={3} />
                <TextArea name="sampleQuestion" label="Sample question (hypothetical)" defaultValue={concept.sampleQuestion} rows={2} />
                <TextArea name="plannedSample" label="Planned sample" defaultValue={concept.sampleDescription} rows={2} />
                <TextArea name="missingFeature" label="Missing feature to show" defaultValue={concept.missingFeature} rows={2} />
                <TextArea name="decisionRule" label="Decision rule" defaultValue={concept.decisionRule} rows={3} />
                <div>
                  <SubmitButton variant="secondary" pendingLabel="Saving…">
                    Save card
                  </SubmitButton>
                </div>
              </ActionForm>
              {card.route === 'worksheet' ? (
                <ConfirmButton
                  action={markSoftwareAction.bind(null, concept.id)}
                  title="Mark this concept as software?"
                  body="The sample becomes an authorized demo project with sample data, and trial activation is measured separately from subscriptions."
                  confirmLabel="Mark as software"
                  variant="quiet"
                  size="sm"
                >
                  This is a software product
                </ConfirmButton>
              ) : null}
            </div>
          </details>
        ) : null}

        <section aria-label="Private sample" className="space-y-3">
          <h3 className="font-display text-base font-semibold text-ink">Private sample</h3>
          {sample ? (
            <>
              <p className="text-sm text-slate">
                {sample.content.title}. Built <Timestamp at={sample.builtAt} timeZone={timeZone} />; {sample.content.verifiedSteps} example step
                {sample.content.verifiedSteps === 1 ? '' : 's'} checked.
              </p>
              {sample.checklist ? (
                <ul className="space-y-1 text-sm text-ink">
                  <li>Examples verified: {sample.checklist.examplesVerified ? 'yes' : 'no'}</li>
                  <li>Personal data: none found</li>
                  <li>Sources: {sample.checklist.sources}</li>
                  <li>Rights: {sample.checklist.rights}</li>
                </ul>
              ) : null}
              <p className="break-all rounded-lg bg-mist px-3 py-2 font-mono text-xs text-ink">{sampleUrl}</p>
              <div className="flex flex-wrap gap-2">
                <CopyButton value={sampleUrl!} label="Copy private link" />
                <LinkButton href={`/s/${sample.slug}?preview=1`} variant="secondary" size="sm" external>
                  Preview
                </LinkButton>
                {canEdit && !released ? (
                  <ConfirmButton
                    action={buildSampleAction.bind(null, concept.id, true)}
                    title="Build the sample again?"
                    body="A new version replaces the current one. The private link stays the same."
                    confirmLabel="Rebuild sample"
                    variant="quiet"
                    size="sm"
                  >
                    Rebuild
                  </ConfirmButton>
                ) : null}
              </div>
              <p className="text-xs text-slate">Share the link with a small group only. The page is not indexed, and opens are counted without personal data.</p>
            </>
          ) : canEdit ? (
            <ActionForm action={buildSampleAction.bind(null, concept.id, false)} aria-label="Build a private sample">
              <p className="text-sm text-slate">One worksheet with labeled quantities, instructions and a worked example the studio checks before storing.</p>
              <div>
                <SubmitButton icon="bulb" pendingLabel="Building…">
                  Build a private sample
                </SubmitButton>
              </div>
            </ActionForm>
          ) : (
            <p className="text-sm text-slate">No sample yet.</p>
          )}
        </section>

        <section aria-label="Demand signals" className="space-y-3">
          <h3 className="font-display text-base font-semibold text-ink">Demand signals</h3>
          <StatTiles tiles={demand.counts.map((c) => ({ label: c.label, value: <span className="num">{c.count}</span>, evidence: c.evidence }))} />
          <p className="text-sm text-slate">
            Each signal is counted on its own; people on the waitlist now: <span className="num">{demand.waitlist}</span>. {demand.revenueNote}
          </p>
          {demand.notes.length > 0 ? (
            <ul className="space-y-2">
              {demand.notes.map((n) => (
                <li key={n.id} className="rounded-xl bg-mist px-3 py-2 text-sm">
                  <span className="font-medium text-ink">{n.kind === 'stopped_halfway' ? 'Stopped halfway' : 'Interview'}</span>
                  <span className="text-slate">
                    {' '}
                    · <Timestamp at={n.occurredAt} timeZone={timeZone} mode="date" />
                  </span>
                  <p className="mt-1 text-ink [overflow-wrap:anywhere]">{n.note}</p>
                </li>
              ))}
            </ul>
          ) : null}
          {canEdit ? (
            <details className="rounded-xl border border-line px-4 py-2">
              <summary className="min-h-11 cursor-pointer py-2 font-medium text-ink">Add an interview note</summary>
              <ActionForm action={addNoteAction.bind(null, product.id)} resetOnSuccess successMessage="Note saved." aria-label="Add an interview note" className="flex flex-col gap-4 pb-3 pt-2">
                <Select name="kind" label="Who" options={NOTE_OPTIONS} defaultValue="stopped_halfway" />
                <TextArea name="note" label="What you learned" hint="Leave out names and contact details; any that slip in are removed." rows={3} required />
                <div>
                  <SubmitButton variant="secondary" pendingLabel="Saving…">
                    Save note
                  </SubmitButton>
                </div>
              </ActionForm>
            </details>
          ) : null}
        </section>

        <section aria-label="Release the offer" className="space-y-3">
          <h3 className="font-display text-base font-semibold text-ink">Release the offer</h3>
          {released ? (
            <>
              <p className="text-sm text-ink">
                Released as offer version {offer?.versionNo ?? '—'} at <Money minor={offer?.priceMinor ?? null} currency={offer?.currency ?? ctx.workspace.settings.currency} />. It now
                uses the same campaign and measurement workflow as every product.
              </p>
              <div className="flex flex-wrap gap-2">
                <LinkButton href={`/app/products/${product.id}`} variant="secondary" size="sm">
                  Product record
                </LinkButton>
                <LinkButton href={`/app/campaigns/new?productId=${encodeURIComponent(product.id)}`} variant="secondary" size="sm">
                  Start a campaign
                </LinkButton>
              </div>
            </>
          ) : concept.stage === 'release' ? (
            <>
              <p className="text-sm text-ink">
                {offer ? (
                  <>
                    Offer version {offer.versionNo} is drafted at <Money minor={offer.priceMinor} currency={offer.currency} /> (<StatusChip status={offer.status} />).
                  </>
                ) : (
                  'The offer version is being drafted from the terms. Reload in a moment.'
                )}
              </p>
              {isOwner && offer ? (
                <div className="flex flex-wrap gap-2">
                  <ConfirmButton
                    action={approveOfferAction.bind(null, concept.id)}
                    title={`Approve offer version ${offer.versionNo}?`}
                    body="Checkout opens for this offer. Campaigns can then use it."
                    confirmLabel="Approve offer"
                    size="sm"
                  >
                    Approve offer
                  </ConfirmButton>
                  <LinkButton href={`/app/products/${product.id}`} variant="secondary" size="sm">
                    Review on the product record
                  </LinkButton>
                </div>
              ) : null}
            </>
          ) : !sample ? (
            <p className="text-sm text-slate">Build and test a private sample first.</p>
          ) : isOwner ? (
            <ActionForm action={releaseOfferAction.bind(null, concept.id)} aria-label="Release the offer">
              <input type="hidden" name="currency" value={ctx.workspace.settings.currency} />
              <MoneyField name="price" label="Price" currency={ctx.workspace.settings.currency} required />
              <TextArea name="deliveryTerms" label="Delivery terms" hint="What the buyer gets and how, e.g. Instant PDF download after payment." rows={2} required />
              <TextField name="includes" label="What is included" hint="Comma separated." optional />
              <TextField name="previewNote" label="Preview" hint="What may be shown before purchase." optional defaultValue={sample.content.title} />
              <Checkbox name="termsReviewed" label="I reviewed the terms" />
              <Checkbox name="deliveryReviewed" label="I reviewed the delivery" />
              <div>
                <SubmitButton pendingLabel="Releasing…">Release as an offer</SubmitButton>
              </div>
            </ActionForm>
          ) : (
            <p className="text-sm text-slate">Only the owner can release an offer.</p>
          )}
        </section>
      </div>
    </Card>
  );
}
