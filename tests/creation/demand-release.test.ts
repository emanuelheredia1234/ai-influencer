import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog, activityLog, aiRequests, demandSignals, jobs, ledgerEntries, orders, products, signups } from '@/db/schema';
import { BlockedError, ForbiddenError, ValidationError } from '@/lib/errors';
import { periodOf } from '@/lib/time';
import { createAsset, type Ctx } from '@/server/core';
import { salesSummary } from '@/server/commerce';
import {
  approveReleasedOffer,
  buildSample,
  demandSummary,
  getConcept,
  listThemes,
  proposeConcept,
  recordDemandSignal,
  recordSampleOpen,
  releaseOffer,
  signUpForSample,
  WAITLIST_REVENUE_NOTE,
} from '@/server/creation';
import { getCurrentOfferVersion, getProduct, listOfferVersions } from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { asPublic, asRole } from '../helpers/factories';
import { importPaint, setupCreation } from './helpers';

const EMAIL = 'Visitor.Person@Example.com';

/**
 * Attach the file buyers receive. Evidence has no export for this yet (listed in the creation
 * report under "Needs from others"), so the test sets the column the way that API would.
 */
async function attachDeliverable(ctx: Ctx, productId: string): Promise<void> {
  const file = await createAsset(ctx, { kind: 'source_file', label: 'Full worksheet', bytes: Buffer.from('%PDF-1.4 full worksheet'), mime: 'application/pdf', productId });
  await withSystem((tx) => tx.update(products).set({ deliverableAssetId: file.id }).where(eq(products.id, productId)));
}

async function sampleReady() {
  const s = await setupCreation();
  await importPaint(s.ctx);
  const [theme] = await listThemes(s.ctx);
  const concept = await proposeConcept(s.ctx, { themeId: theme!.theme.id });
  const built = await buildSample(s.ctx, concept.id);
  return { ...s, concept, slug: built.slug };
}

const RELEASE = {
  priceMinor: 900,
  currency: 'usd',
  deliveryTerms: 'Instant PDF download after payment. No physical item is shipped',
  previewNote: 'The one-room sample worksheet',
  includes: 'room worksheet, whole-house worksheet and coverage table',
  termsReviewed: true as const,
  deliveryReviewed: true as const,
};

describe('creation: demand signals (N4)', () => {
  useTestDb({ postgres: true });

  it('stores a sign-up email only in signups and records a demand signal', async () => {
    const { ctx, concept, slug } = await sampleReady();
    await recordSampleOpen(slug);
    await recordSampleOpen(slug);
    const first = await signUpForSample(slug, { email: EMAIL, consent: true, wantsFullProduct: false });
    expect(first).toEqual({ status: 'joined', fullRequestRecorded: false });
    // Same person again, now asking for the full product: no second sign-up, one full request.
    const second = await signUpForSample(slug, { email: 'visitor.person@example.com ', consent: true, wantsFullProduct: true });
    expect(second).toEqual({ status: 'already_joined', fullRequestRecorded: true });
    await expect(signUpForSample(slug, { email: 'someone@example.com', consent: false as unknown as true })).rejects.toBeInstanceOf(ValidationError);
    await expect(signUpForSample(slug, { email: 'not-an-email', consent: true })).rejects.toBeInstanceOf(ValidationError);

    const rows = await withSystem((tx) => tx.select().from(signups).where(eq(signups.workspaceId, ctx.workspaceId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: 'visitor.person@example.com', wantsFullProduct: true, productId: concept.productId });

    const summary = await demandSummary(ctx, concept.productId);
    const count = Object.fromEntries(summary.counts.map((c) => [c.kind, c.count]));
    expect(count).toEqual({ sample_open: 2, signup: 1, full_request: 1, interview: 0, stopped_halfway: 0 });
    expect(summary.counts.every((c) => c.evidence === 'observed')).toBe(true);
    expect(summary.waitlist).toBe(1);

    // The address appears nowhere but the signups table.
    const elsewhere = JSON.stringify([
      await withSystem((tx) => tx.select().from(demandSignals).where(eq(demandSignals.workspaceId, ctx.workspaceId))),
      await withSystem((tx) => tx.select().from(activityLog).where(eq(activityLog.workspaceId, ctx.workspaceId))),
      await withSystem((tx) => tx.select().from(accessLog)),
      await withSystem((tx) => tx.select().from(aiRequests).where(eq(aiRequests.workspaceId, ctx.workspaceId))),
      await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.workspaceId, ctx.workspaceId))),
    ]).toLowerCase();
    expect(elsewhere).not.toContain('visitor.person');
    expect(elsewhere).not.toContain('example.com');
  });

  it('never counts the waitlist as revenue', async () => {
    const { ctx, concept, slug, clock } = await sampleReady();
    for (let i = 0; i < 5; i++) await signUpForSample(slug, { email: `person${i}@example.com`, consent: true, wantsFullProduct: true });
    const summary = await demandSummary(ctx, concept.productId);
    expect(summary.revenueMinor).toBeNull();
    expect(summary.revenueNote).toBe(WAITLIST_REVENUE_NOTE);
    const sales = await salesSummary(ctx, { period: periodOf(clock.now(), ctx.workspace.settings.timezone) });
    expect(sales).toMatchObject({ paidOrders: 0, grossMinor: 0 });
    expect(sales.byCurrency.every((f) => f.paidOrders === 0 && f.grossMinor === 0)).toBe(true);
    expect(await withSystem((tx) => tx.select().from(orders).where(eq(orders.workspaceId, ctx.workspaceId)))).toHaveLength(0);
    expect(await withSystem((tx) => tx.select().from(ledgerEntries).where(eq(ledgerEntries.workspaceId, ctx.workspaceId)))).toHaveLength(0);
  });

  it('keeps interview notes, including someone who stopped halfway, without names', async () => {
    const { ctx, concept } = await sampleReady();
    await recordDemandSignal(asRole(ctx, 'editor'), {
      productId: concept.productId,
      kind: 'stopped_halfway',
      note: 'Talked to Jennifer Wu (555-201-3344): stopped at the coverage step because the can listed a range.',
    });
    const summary = await demandSummary(ctx, concept.productId);
    expect(summary.notes).toHaveLength(1);
    expect(summary.notes[0]!.note).toMatch(/stopped at the coverage step/);
    expect(summary.notes[0]!.note).not.toMatch(/Jennifer|Wu\b|3344/);
    // Visitors cannot write notes or fake sign-ups.
    await expect(recordDemandSignal(asPublic(ctx), { productId: concept.productId, kind: 'interview', note: 'x' })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(recordDemandSignal(ctx, { productId: concept.productId, kind: 'signup' })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('creation: release the offer (N5)', () => {
  useTestDb({ postgres: true });

  it('requires the owner, then creates a versioned offer on the product through the evidence workflow', async () => {
    const { ctx, concept, drain } = await sampleReady();
    await expect(releaseOffer(asRole(ctx, 'editor'), concept.id, RELEASE)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(releaseOffer(ctx, concept.id, { ...RELEASE, deliveryReviewed: undefined as unknown as true })).rejects.toBeInstanceOf(BlockedError);
    expect((await getConcept(ctx, concept.id)).deliveryReviewed).toBe(false);
    // No checkout before release: the product has no offer.
    expect(await getCurrentOfferVersion(ctx, concept.productId)).toBeNull();
    await expect(approveReleasedOffer(ctx, concept.id)).rejects.toBeInstanceOf(BlockedError);

    const released = await releaseOffer(ctx, concept.id, RELEASE);
    expect(released.concept).toMatchObject({ stage: 'release', termsReviewed: true, deliveryReviewed: true });
    expect(released.extractionJobId).toBeTruthy();
    await drain();

    const offers = await listOfferVersions(ctx, concept.productId);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ status: 'draft', versionNo: 1, priceMinor: 900, currency: 'USD', title: 'Paint estimating worksheet' });
    expect(offers[0]!.renewalTerms).toMatch(/One-time/);
    expect(offers[0]!.contents).toContain('room worksheet');
    expect(offers[0]!.fieldEvidence.price).toBeTruthy();

    await expect(approveReleasedOffer(asRole(ctx, 'editor'), concept.id)).rejects.toBeInstanceOf(ForbiddenError);
    // Nothing to deliver yet: the offer is not approved and the product is not sellable.
    await expect(approveReleasedOffer(ctx, concept.id)).rejects.toThrow(/file buyers receive/);
    expect(await getProduct(ctx, concept.productId)).toMatchObject({ status: 'draft' });
    expect((await listOfferVersions(ctx, concept.productId)).every((v) => v.status !== 'approved')).toBe(true);
    await attachDeliverable(ctx, concept.productId);
    const { concept: done, offer } = await approveReleasedOffer(ctx, concept.id);
    expect(offer).toMatchObject({ status: 'approved', priceMinor: 900 });
    expect(done).toMatchObject({ stage: 'released', validation: 'validated' });
    const product = await getProduct(ctx, concept.productId);
    expect(product).toMatchObject({ mode: 'creation', status: 'active', currentOfferVersionId: offer.id });

    // Releasing again is refused; the same terms imported twice would add nothing.
    await expect(releaseOffer(ctx, concept.id, RELEASE)).rejects.toBeInstanceOf(ValidationError);
  });

  it('approves only the draft with the price of the latest release', async () => {
    const { ctx, concept, drain } = await sampleReady();
    await attachDeliverable(ctx, concept.productId);
    await releaseOffer(ctx, concept.id, RELEASE);
    await drain();
    const corrected = await releaseOffer(ctx, concept.id, { ...RELEASE, priceMinor: 1900 });
    // The 9.00 draft is from earlier terms: refused until the 19.00 draft exists.
    await expect(approveReleasedOffer(ctx, concept.id)).rejects.toThrow(/still being drafted/);
    await drain();
    const { offer } = await approveReleasedOffer(ctx, concept.id);
    expect(offer).toMatchObject({ status: 'approved', priceMinor: 1900, currency: 'USD' });
    expect(offer.fieldEvidence.price?.sourceVersionId).toBe(corrected.sourceVersionId);
    const versions = await listOfferVersions(ctx, concept.productId);
    expect(versions.filter((v) => v.status === 'approved')).toHaveLength(1);
  });

  it('refuses a release before a sample was built and tested', async () => {
    const s = await setupCreation();
    await importPaint(s.ctx);
    const [theme] = await listThemes(s.ctx);
    const concept = await proposeConcept(s.ctx, { themeId: theme!.theme.id });
    await expect(releaseOffer(s.ctx, concept.id, RELEASE)).rejects.toBeInstanceOf(BlockedError);
  });
});
