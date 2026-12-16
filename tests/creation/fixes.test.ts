import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets, concepts, demandSignals, sourceVersions } from '@/db/schema';
import { BlockedError } from '@/lib/errors';
import { listActivity } from '@/server/core';
import {
  buildSample,
  getSampleBySlug,
  listThemes,
  proposeConcept,
  recordSampleOpen,
  redactText,
  releaseOffer,
  updateConcept,
} from '@/server/creation';
import { scanSourcesAndRights } from '@/server/creation/rights';
import { simulateSample } from '@/server/creation/simulators';
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { useTestDb } from '../helpers/db';
import { importPaint, setupCreation } from './helpers';

async function conceptReady() {
  const s = await setupCreation();
  await importPaint(s.ctx);
  const [theme] = await listThemes(s.ctx);
  const concept = await proposeConcept(s.ctx, { themeId: theme!.theme.id });
  return { ...s, concept };
}

function sampleTexts(input: ReturnType<typeof simulateSample>): string[] {
  return [
    input.title,
    input.intro,
    ...input.instructions,
    ...input.fields.flatMap((f) => [f.label, f.unit, f.hint]),
    input.example.description,
    ...input.example.steps.flatMap((s) => [s.label, s.unit]),
  ];
}

describe('creation: redaction keeps ordinary text (CR-4 guard against over-redaction)', () => {
  it('does not treat verbs, sign-off words or lower-case words as names', () => {
    for (const input of [
      "I'm painting my kitchen this weekend, call me back if you can.",
      'my name is not important, how much paint for a hallway?',
      'Best paint for a bathroom ceiling?',
      'Thanks\nfor the worksheet idea',
      'I am trying to work out coats for dark blue walls.',
    ]) {
      expect(redactText(input).text, input).toBe(input);
    }
  });

  it('removes names in other scripts and after a line-break sign-off', () => {
    expect(redactText('Gracias,\nMaría').text).not.toContain('María');
    expect(redactText('call me Zoë').text).not.toContain('Zoë');
    // A capitalised word right before a listed first name does not hide it.
    expect(redactText('Ask Sarah Kim about the coats.').text).toBe('Ask [name] about the coats.');
    expect(redactText('Hi Maria, how much primer?').text).toBe('Hi [name], how much primer?');
  });
});

describe('creation: sources and rights scan (CR-5)', () => {
  it('passes the studio samples and flags quotes, brands, testimonials and copied text', () => {
    const doc = (text: string): SimulatorInput => ({ purpose: 'creation.sample', system: '', instruction: text, documents: [{ id: 'c', label: 'Concept', text: 'Product idea: Paint estimating worksheet' }] }) as unknown as SimulatorInput;
    expect(scanSourcesAndRights(sampleTexts(simulateSample(doc('worksheet'))))).toEqual([]);
    expect(scanSourcesAndRights(sampleTexts(simulateSample(doc('software route'))))).toEqual([]);
    const kinds = (t: string) => scanSourcesAndRights([t]).map((f) => f.kind);
    expect(kinds('As Sherwin-Williams puts it: "One gallon covers 400 square feet."')).toEqual(expect.arrayContaining(['quotation', 'attribution', 'brand']));
    expect(kinds('Copied from their coverage chart.')).toContain('copied');
    expect(kinds('A happy customer loved it.')).toContain('testimonial');
    expect(kinds('Benjamin Moore lists 350 sq ft per gallon.')).toContain('brand');
    expect(kinds('See paintcalc.com for more.')).toContain('website');
    expect(kinds('Read the coverage per gallon printed on the can.')).toEqual([]);
  });

  useTestDb({ postgres: true });

  it('refuses to store a sample with third-party material and logs why', async () => {
    const { ctx, concept } = await conceptReady();
    registerSimulator('creation.sample', (input: SimulatorInput) => ({ ...simulateSample(input), intro: 'According to Behr, one gallon covers 400 square feet.' }));
    try {
      await expect(buildSample(ctx, concept.id)).rejects.toBeInstanceOf(BlockedError);
    } finally {
      registerSimulator('creation.sample', simulateSample);
    }
    const stored = await withSystem((tx) => tx.select().from(assets).where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.kind, 'sample_doc'))));
    expect(stored).toHaveLength(0);
    const log = await listActivity(ctx, { subject: { type: 'concept', id: concept.id } });
    expect(log.some((e) => e.action === 'sample.blocked' && /third-party/.test(e.summary))).toBe(true);
    // A clean draft is stored, and its record says what was scanned instead of a blanket promise.
    const built = await buildSample(ctx, concept.id);
    const checklist = (built.asset.meta as { checklist: { sources: string; thirdPartyMaterial: string } }).checklist;
    expect(checklist.thirdPartyMaterial).toBe('none_found');
    expect(checklist.sources).toMatch(/^Checked by the studio/);
  });
});

describe('creation: concurrent sample builds (CR-3)', () => {
  useTestDb({ postgres: true });

  it('concurrent rebuilds keep the one link and leave one current sample', async () => {
    const { ctx, concept } = await conceptReady();
    const first = await buildSample(ctx, concept.id);
    const results = await Promise.all([buildSample(ctx, concept.id, { rebuild: true }), buildSample(ctx, concept.id, { rebuild: true })]);
    expect(results.map((r) => r.slug)).toEqual([first.slug, first.slug]);
    const [row] = await withSystem((tx) => tx.select().from(concepts).where(eq(concepts.id, concept.id)));
    expect(results.map((r) => r.asset.id)).toContain(row!.sampleAssetId);
    expect(await getSampleBySlug(first.slug)).not.toBeNull();
    // The first sample plus the one rebuild that won; the losing rebuild's file was removed.
    const stored = await withSystem((tx) => tx.select({ id: assets.id }).from(assets).where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.kind, 'sample_doc'))));
    expect(stored).toHaveLength(2);
  });
});

describe('creation: typed text is redacted before storage and prompts (CR-6)', () => {
  useTestDb({ postgres: true });

  it('redacts edited card fields and release terms', async () => {
    const { ctx, concept } = await conceptReady();
    const updated = await updateConcept(ctx, concept.id, {
      decisionRule: 'Ask Sarah Kim at dana.kim@example.com: build it if 20 of 100 people sign up.',
      alternatives: [{ name: 'Free calculator', note: 'Mentioned by maria.lopez@example.com' }],
    });
    expect(updated.decisionRule).not.toMatch(/sarah|kim\b|example\.com/i);
    expect(updated.alternatives[0]!.note).not.toContain('example.com');
    await buildSample(ctx, concept.id);
    const released = await releaseOffer(ctx, concept.id, {
      priceMinor: 900,
      currency: 'USD',
      deliveryTerms: 'Instant PDF download after payment; questions to help@brushroller.example or 555-201-3344',
      termsReviewed: true,
      deliveryReviewed: true,
    });
    const [version] = await withSystem((tx) => tx.select().from(sourceVersions).where(eq(sourceVersions.id, released.sourceVersionId)));
    const text = JSON.stringify(version);
    expect(text).not.toContain('help@brushroller.example');
    expect(text).not.toContain('201-3344');
  });
});

describe('creation: sample opens are not inflated (CR-7)', () => {
  useTestDb({ postgres: true });

  it('does not count a member of the workspace opening the link, and counts an outsider', async () => {
    const { ctx, concept, user } = await conceptReady();
    const { slug } = await buildSample(ctx, concept.id);
    const other = await setupCreation({ name: 'Someone Else' });
    expect(await recordSampleOpen(slug, { viewerUserId: user.id })).toBe(false);
    expect(await recordSampleOpen(slug, { viewerUserId: other.user.id })).toBe(true);
    expect(await recordSampleOpen(slug)).toBe(true);
    const opens = await withSystem((tx) => tx.select().from(demandSignals).where(and(eq(demandSignals.productId, concept.productId), eq(demandSignals.kind, 'sample_open'))));
    expect(opens).toHaveLength(2);
  });
});
