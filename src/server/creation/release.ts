/**
 * Releasing a concept as an offer (REQUIREMENTS N5): after the owner's approval, the concept's
 * product gets versioned offer terms (price, delivery terms, preview, checkout) through the
 * evidence workflow, so the exact campaign and measurement workflow is reused (L1).
 *
 * Step 1 `releaseOffer` (owner): records that terms and delivery were reviewed, writes the
 * offer terms as a source of the product (evidence `importTextSource`), which queues the
 * evidence domain's `offer.extract` job; that job drafts the offer version with per-field
 * evidence and runs the price check.
 * Step 2 `approveReleasedOffer` (owner): approves that offer version (evidence
 * `approveOfferVersion`) and marks the concept released. Only the draft that states the owner's
 * latest price is approved, and only once the product has a file to deliver.
 */
import { z } from 'zod';
import { formatMoney, isMinorAmount } from '@/lib/money';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { getJobByTaskKey, listActivity, logActivity, requireRole, type Ctx } from '@/server/core';
import { approveOfferVersion, getProduct, importTextSource, listOfferVersions, type OfferVersion } from '@/server/evidence';
import { conceptRoute, getConcept, setConceptState } from './concepts';
import { redactText } from './redact';
import { NO_CHECKOUT_NOTE, SOFTWARE_MEASUREMENT, type Concept } from './types';

const releaseSchema = z.object({
  priceMinor: z.number().int().refine(isMinorAmount, 'Enter a price.').refine((n) => n > 0, 'The price must be more than zero.'),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'Use a three-letter currency code such as USD.')
    .transform((c) => c.toUpperCase()),
  /** What the buyer gets and how: e.g. "Instant PDF download after payment. No physical item is shipped." */
  deliveryTerms: z.string().trim().min(10, 'Describe how the buyer receives the product.').max(600),
  /** What may be previewed publicly before purchase. */
  previewNote: z.string().trim().max(400).default(''),
  /** What is included, comma separated. */
  includes: z.string().trim().max(400).default(''),
  termsReviewed: z.literal(true, { error: 'Confirm that you reviewed the terms.' }),
  deliveryReviewed: z.literal(true, { error: 'Confirm that you reviewed the delivery.' }),
});

export type ReleaseInput = z.input<typeof releaseSchema>;

export interface ReleaseResult {
  concept: Concept;
  productId: string;
  sourceVersionId: string;
  /** The evidence `offer.extract` job that drafts the offer version (null when these exact terms were imported before). */
  extractionJobId: string | null;
}

/** The offer terms as the seller's own text: one fact per line, so each field cites its line. */
export function offerTermsText(input: { name: string; problem: string; priceMinor: number; currency: string; deliveryTerms: string; previewNote: string; includes: string; software: boolean }): string {
  const lines = [
    input.name,
    input.problem ? redactText(input.problem).text : '',
    input.includes ? `What is included: ${input.includes.replace(/\.$/, '')}.` : '',
    `Price: ${formatMoney(input.priceMinor, input.currency)}${input.software ? '' : ', one-time purchase'}.`,
    `Delivery: ${input.deliveryTerms.replace(/\.$/, '')}.`,
    input.previewNote ? `Preview: ${input.previewNote.replace(/\.$/, '')}.` : '',
    input.software ? `Measurement: ${SOFTWARE_MEASUREMENT.rule}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * The owner releases a tested concept as an offer. Refused for anyone but the owner, and until
 * terms and delivery are confirmed as reviewed ("No checkout until terms and delivery are
 * reviewed"). Idempotent: the same terms again change nothing.
 */
export async function releaseOffer(ctx: Ctx, conceptId: string, input: ReleaseInput): Promise<ReleaseResult> {
  requireRole(ctx, 'owner');
  const parsed = releaseSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors = z.flattenError(parsed.error).fieldErrors;
    const reviewMissing = Boolean(fieldErrors.termsReviewed || fieldErrors.deliveryReviewed);
    if (reviewMissing) throw new BlockedError('not_approved', NO_CHECKOUT_NOTE, { fieldErrors });
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the offer terms.', { fieldErrors });
  }
  // The terms become a product source read by the offer.extract model: no names or contact details.
  const data = {
    ...parsed.data,
    deliveryTerms: redactText(parsed.data.deliveryTerms).text,
    previewNote: redactText(parsed.data.previewNote).text,
    includes: redactText(parsed.data.includes).text,
  };
  const concept = await getConcept(ctx, conceptId);
  if (concept.stage === 'released') throw new ValidationError('This concept is already released.');
  if (!concept.sampleAssetId) throw new BlockedError('not_approved', 'Build and test a private sample before releasing the offer.');
  const product = await getProduct(ctx, concept.productId);
  if (!product) throw new NotFoundError('Product');
  const software = (await conceptRoute(ctx, concept, product)) === 'software';

  const text = offerTermsText({ name: product.name, problem: concept.problem, ...data, software });
  return ctx.db(async () => {
    const updated = await setConceptState(ctx, concept.id, { termsReviewed: true, deliveryReviewed: true, stage: 'release' });
    const imported = await importTextSource(ctx, product.id, { label: `${product.name}: offer terms`, text, role: 'file' });
    const job = imported.created ? await getJobByTaskKey(ctx, `offer.extract:${product.id}:${imported.version.id}`) : null;
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'concept.release_requested',
      subjectType: 'concept',
      subjectId: concept.id,
      productId: product.id,
      summary: `Owner reviewed terms and delivery and released "${product.name}" for an offer at ${formatMoney(data.priceMinor, data.currency)}. The offer version is drafted from these terms for approval.`,
      detail: { priceMinor: data.priceMinor, currency: data.currency, sourceVersionId: imported.version.id, software },
    });
    return { concept: updated, productId: product.id, sourceVersionId: imported.version.id, extractionJobId: job?.id ?? null };
  });
}

interface ReleaseRequest {
  sourceVersionId: string;
  priceMinor: number;
  currency: string;
}

/** The owner's latest release of this concept (price, currency, terms source), from its activity. */
async function latestReleaseRequest(ctx: Ctx, conceptId: string): Promise<ReleaseRequest | null> {
  const entries = await listActivity(ctx, { subject: { type: 'concept', id: conceptId }, limit: 200 });
  const entry = entries.find((e) => e.action === 'concept.release_requested');
  const detail = (entry?.detail ?? {}) as Partial<ReleaseRequest>;
  if (typeof detail.sourceVersionId !== 'string' || typeof detail.priceMinor !== 'number' || typeof detail.currency !== 'string') return null;
  return { sourceVersionId: detail.sourceVersionId, priceMinor: detail.priceMinor, currency: detail.currency };
}

/**
 * The owner approves the drafted offer version and the concept becomes a released product.
 *
 * Only the offer version drafted from the owner's latest release is approved: its price must
 * cite the terms text of that release and state exactly the price and currency the owner
 * entered. A draft from earlier terms (the owner changed the price since) is never approved.
 * Refused while that draft does not exist yet, while it is held or in price conflict, and
 * while the product has no file to deliver: checkout never takes payment for nothing.
 */
export async function approveReleasedOffer(ctx: Ctx, conceptId: string): Promise<{ concept: Concept; offer: OfferVersion }> {
  requireRole(ctx, 'owner');
  const concept = await getConcept(ctx, conceptId);
  if (concept.stage !== 'release' && concept.stage !== 'released') {
    throw new BlockedError('not_approved', 'Release the concept with its price and delivery terms first.');
  }
  if (!concept.termsReviewed || !concept.deliveryReviewed) throw new BlockedError('not_approved', NO_CHECKOUT_NOTE);
  const request = await latestReleaseRequest(ctx, concept.id);
  if (!request) throw new BlockedError('not_approved', 'Release the concept with its price and delivery terms first.');

  const versions = await listOfferVersions(ctx, concept.productId);
  const fromRelease = versions.filter((v) => v.status !== 'superseded' && v.fieldEvidence.price?.sourceVersionId === request.sourceVersionId);
  const offer =
    fromRelease.find((v) => v.priceMinor === request.priceMinor && v.currency === request.currency && v.status !== 'on_hold') ?? null;
  if (!offer) {
    const other = fromRelease[0];
    if (other && (other.priceMinor !== request.priceMinor || other.currency !== request.currency)) {
      throw new BlockedError(
        'not_approved',
        `The drafted offer states ${other.priceMinor === null ? 'no price' : formatMoney(other.priceMinor, other.currency)}, but you released it at ${formatMoney(request.priceMinor, request.currency)}. Check the terms and release again.`,
        { offerVersionId: other.id },
      );
    }
    throw new BlockedError('not_approved', 'The offer version is still being drafted from your latest terms. Check again in a moment.');
  }

  const product = await getProduct(ctx, concept.productId);
  if (!product) throw new NotFoundError('Product');
  if (!product.deliverableAssetId) {
    throw new BlockedError(
      'not_approved',
      'Add the file buyers receive before approving the offer. No checkout until terms and delivery are reviewed and there is something to deliver.',
    );
  }

  const approved = await approveOfferVersion(ctx, offer.id);
  const updated = await ctx.db(async () => {
    const row = await setConceptState(ctx, concept.id, { stage: 'released', validation: 'validated' });
    if (concept.stage !== 'released') {
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'concept.released',
        subjectType: 'concept',
        subjectId: concept.id,
        productId: concept.productId,
        summary: `Released the concept as offer version ${approved.versionNo} at ${approved.priceMinor === null ? '—' : formatMoney(approved.priceMinor, approved.currency)}. Campaigns, links and sales now use the standard workflow.`,
        detail: { offerVersionId: approved.id, priceMinor: approved.priceMinor, currency: approved.currency, sourceVersionId: request.sourceVersionId },
      });
    }
    return row;
  });
  return { concept: updated, offer: approved };
}
