import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets, demandSignals, signups } from '@/db/schema';
import {
  approveReleasedOffer,
  buildSample,
  getSampleBySlug,
  listThemes,
  proposeConcept,
  redactText,
  releaseOffer,
  signUpForSample,
} from '@/server/creation';
import { simulateSample } from '@/server/creation/simulators';
import { getProduct, listOfferVersions } from '@/server/evidence';
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { useTestDb } from '../helpers/db';
import { importPaint, setupCreation } from './helpers';

const RELEASE = {
  priceMinor: 900,
  currency: 'usd',
  deliveryTerms: 'Instant PDF download after payment. No physical item is shipped',
  previewNote: 'The one-room sample worksheet',
  includes: 'room worksheet, whole-house worksheet and coverage table',
  termsReviewed: true as const,
  deliveryReviewed: true as const,
};

async function conceptReady() {
  const s = await setupCreation();
  await importPaint(s.ctx);
  const [theme] = await listThemes(s.ctx);
  const concept = await proposeConcept(s.ctx, { themeId: theme!.theme.id });
  return { ...s, concept };
}

describe('review: redaction misses common name forms (N1 "Remove names")', () => {
  it('removes a lower-case name after "my name is"', () => {
    const r = redactText('my name is maria lopez and I need a paint estimate');
    expect(r.text.toLowerCase()).not.toContain('maria');
    expect(r.text.toLowerCase()).not.toContain('lopez');
  });

  it('removes a name introduced by "I\'m" when it is not in the common first-name list', () => {
    const r = redactText("Hi, I'm Hector Ramirez. How many gallons for a bedroom?");
    expect(r.text).not.toContain('Hector');
    expect(r.text).not.toContain('Ramirez');
  });

  it('removes an accented common first name', () => {
    const r = redactText('José García asked how much primer to buy.');
    expect(r.text).not.toContain('José');
    expect(r.text).not.toContain('García');
  });

  it('removes a sign-off name on its own line without a comma', () => {
    const r = redactText('How much paint for two coats?\nRegards\nHector');
    expect(r.text).not.toContain('Hector');
  });
});

describe('review: private sample under concurrency (N3)', () => {
  useTestDb({ postgres: true });

  it('two simultaneous first builds keep one working link', async () => {
    const { ctx, concept } = await conceptReady();
    const [a, b] = await Promise.all([buildSample(ctx, concept.id), buildSample(ctx, concept.id)]);
    // Whatever each caller was told must still open.
    expect(await getSampleBySlug(a.slug)).not.toBeNull();
    expect(await getSampleBySlug(b.slug)).not.toBeNull();
    const stored = await withSystem((tx) => tx.select({ id: assets.id }).from(assets).where(eq(assets.kind, 'sample_doc')));
    expect(stored).toHaveLength(1);
  });

  it('concurrent identical sign-ups store one email and one signal', async () => {
    const { ctx, concept } = await conceptReady();
    const built = await buildSample(ctx, concept.id);
    const input = { email: 'person@example.com', consent: true as const };
    await Promise.all([signUpForSample(built.slug, input), signUpForSample(built.slug, input), signUpForSample(built.slug, input)]);
    const rows = await withSystem((tx) => tx.select().from(signups).where(eq(signups.productId, concept.productId)));
    expect(rows).toHaveLength(1);
    const signals = await withSystem((tx) => tx.select().from(demandSignals).where(eq(demandSignals.productId, concept.productId)));
    expect(signals.filter((s) => s.kind === 'signup')).toHaveLength(1);
  });
});

describe('review: sources and rights check (N3)', () => {
  useTestDb({ postgres: true });
  afterEach(() => registerSimulator('creation.sample', simulateSample));

  it('does not certify "no third-party text" for a sample that quotes a brand and a customer', async () => {
    const { ctx, concept } = await conceptReady();
    registerSimulator('creation.sample', (input: SimulatorInput) => {
      const base = simulateSample(input);
      return {
        ...base,
        intro: 'As Sherwin-Williams puts it on their site: "One gallon covers up to 400 square feet." Copied from their coverage chart.',
        instructions: [...base.instructions, '"This saved me two trips to the store!" said one happy customer.'],
      };
    });
    let stored: { sources?: string } | null = null;
    try {
      const built = await buildSample(ctx, concept.id);
      stored = (built.asset.meta as { checklist: { sources: string } }).checklist;
    } catch {
      stored = null; // refusing the sample is an acceptable fix
    }
    if (stored) expect(stored.sources).not.toMatch(/No third-party text/);
  });
});

describe('review: release approves the price the owner entered (N5)', () => {
  useTestDb({ postgres: true });

  it('does not approve a stale draft after the owner re-released with a new price', async () => {
    const { ctx, concept, drain } = await conceptReady();
    await buildSample(ctx, concept.id);
    await releaseOffer(ctx, concept.id, RELEASE);
    await drain(); // draft v1 at 9.00
    // The owner corrects the price before approving; the new draft is not extracted yet.
    await releaseOffer(ctx, concept.id, { ...RELEASE, priceMinor: 1900 });
    let approvedPrice: number | null = null;
    try {
      const { offer } = await approveReleasedOffer(ctx, concept.id);
      approvedPrice = offer.priceMinor;
    } catch {
      approvedPrice = null; // refusing until the new draft exists is acceptable
    }
    if (approvedPrice !== null) expect(approvedPrice).toBe(1900);
    const versions = await listOfferVersions(ctx, concept.productId);
    expect(versions.filter((v) => v.status === 'approved' && v.priceMinor === 900)).toHaveLength(0);
  });

  it('does not make a product sellable with nothing to deliver', async () => {
    const { ctx, concept, drain } = await conceptReady();
    await buildSample(ctx, concept.id);
    await releaseOffer(ctx, concept.id, RELEASE);
    await drain();
    let released = true;
    try {
      await approveReleasedOffer(ctx, concept.id);
    } catch {
      released = false;
    }
    if (released) {
      const product = await getProduct(ctx, concept.productId);
      expect(product?.status === 'active' && product.deliverableAssetId === null).toBe(false);
    }
  });
});

describe('review: isolation and idempotency checks that should hold', () => {
  useTestDb({ postgres: true });

  it('public and member contexts of one workspace cannot touch another workspace concept', async () => {
    const a = await conceptReady();
    const b = await setupCreation({ name: 'Other Co' });
    const { recordDemandSignal, demandSummary } = await import('@/server/creation');
    const { asPublic } = await import('../helpers/factories');
    await expect(recordDemandSignal(asPublic(b.ctx), { productId: a.concept.productId, kind: 'full_request' })).rejects.toThrow();
    const s = await demandSummary(b.ctx, a.concept.productId);
    expect(s.counts.every((c) => c.count === 0)).toBe(true);
    await expect(buildSample(b.ctx, a.concept.id)).rejects.toThrow();
  });

  it('concurrent identical imports store each request once', async () => {
    const s = await setupCreation();
    const { importRequests } = await import('@/server/creation');
    const { requestEvidence } = await import('@/db/schema');
    const input = { pasted: 'How much paint for a hallway?\nHow many coats on new drywall?', defaults: { permitted: true }, group: false };
    await Promise.all([importRequests(s.ctx, input), importRequests(s.ctx, input), importRequests(s.ctx, input)]);
    const rows = await withSystem((tx) => tx.select().from(requestEvidence).where(eq(requestEvidence.workspaceId, s.ctx.workspaceId)));
    expect(rows).toHaveLength(2);
  });
});

describe('review: personal data in model prompts', () => {
  useTestDb({ postgres: true });
  afterEach(() => registerSimulator('creation.sample', simulateSample));

  it('an edited concept card does not carry an email into the sample prompt', async () => {
    const { ctx, concept } = await conceptReady();
    const { updateConcept } = await import('@/server/creation');
    await updateConcept(ctx, concept.id, { problem: 'Painters like dana.kim@example.com (555) 201-3344 keep buying too much paint.' });
    let prompt = '';
    registerSimulator('creation.sample', (input: SimulatorInput) => {
      prompt = input.documents.map((d) => d.text).join('\n');
      return simulateSample(input);
    });
    await buildSample(ctx, concept.id);
    expect(prompt).not.toContain('dana.kim@example.com');
    expect(prompt).not.toContain('201-3344');
  });
});
