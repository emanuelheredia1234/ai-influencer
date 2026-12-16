import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog, assets, concepts } from '@/db/schema';
import { BlockedError, ForbiddenError, NotFoundError } from '@/lib/errors';
import { listActivity, readAsset, readPublicAsset } from '@/server/core';
import {
  buildSample,
  getConcept,
  getSampleBySlug,
  ideasOverview,
  listThemes,
  markSoftwareRoute,
  proposeConcept,
  SAMPLE_SLUG_PATTERN,
  SOFTWARE_MEASUREMENT,
  verifySample,
} from '@/server/creation';
import { simulateSample } from '@/server/creation/simulators';
import { registerSimulator, type SimulatorInput } from '@/server/providers/llm';
import { GET as samplePdf } from '@/app/(public)/s/[slug]/sample.pdf/route';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { importPaint, setupCreation } from './helpers';

async function conceptReady(opts: { name?: string } = {}) {
  const s = await setupCreation(opts);
  await importPaint(s.ctx);
  const [theme] = await listThemes(s.ctx);
  const concept = await proposeConcept(s.ctx, { themeId: theme!.theme.id });
  return { ...s, concept };
}

const pdfRequest = (slug: string) => samplePdf(new Request(`http://localhost/s/${slug}/sample.pdf`), { params: Promise.resolve({ slug }) });

describe('creation: private sample (N3)', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    // Restore the real stand-in after tests that replace it.
    registerSimulator('creation.sample', simulateSample);
  });

  it('builds one checked worksheet, stores it privately and shares it through an unguessable slug', async () => {
    const { ctx, concept } = await conceptReady();
    const built = await buildSample(asRole(ctx, 'editor'), concept.id);
    expect(built.created).toBe(true);
    expect(built.slug).toMatch(SAMPLE_SLUG_PATTERN);
    expect(built.slug).not.toContain(concept.id);
    expect(built.asset).toMatchObject({ kind: 'sample_doc', mime: 'application/pdf', publicOk: false, productId: concept.productId });
    expect(built.content.verifiedSteps).toBe(6);
    expect(verifySample(built.content)).toEqual([]);
    expect(built.content.fields.map((f) => f.label)).toContain('Coverage per gallon (from the can)');
    expect(built.concept).toMatchObject({ stage: 'test', validation: 'testing', sampleSlug: built.slug, sampleAssetId: built.asset.id });
    const meta = built.asset.meta as { checklist: { examplesVerified: boolean; personalData: string; rights: string } };
    expect(meta.checklist).toMatchObject({ examplesVerified: true, personalData: 'none_found' });

    // Asking again returns the same sample; a rebuild keeps the link.
    const again = await buildSample(ctx, concept.id);
    expect(again).toMatchObject({ created: false, slug: built.slug });
    const rebuilt = await buildSample(ctx, concept.id, { rebuild: true });
    expect(rebuilt.slug).toBe(built.slug);
    expect(rebuilt.asset.id).not.toBe(built.asset.id);

    // Public view by slug: content, no ids.
    const view = await getSampleBySlug(built.slug);
    expect(view).toMatchObject({ productName: 'Paint estimating worksheet', sellerName: 'Brush & Roller', isDemo: false, released: false });
    expect(JSON.stringify(view)).not.toMatch(/ws_|prod_|cpt_|ast_/);

    // The PDF is served by slug only, never indexed or cached.
    const res = await pdfRequest(built.slug);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('x-robots-tag')).toMatch(/noindex/);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
    const log = await withSystem((tx) => tx.select().from(accessLog).where(eq(accessLog.resourceId, rebuilt.asset.id)));
    expect(log.some((l) => l.action === 'sample_download' && l.decision === 'allow')).toBe(true);

    // A viewer cannot build one.
    await expect(buildSample(asRole(ctx, 'viewer'), concept.id, { rebuild: true })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('is private: unknown or malformed slugs find nothing, and the asset is not public', async () => {
    const { ctx, concept } = await conceptReady();
    const built = await buildSample(ctx, concept.id);
    const lastChar = built.slug.at(-1) === 'a' ? 'b' : 'a';
    for (const slug of ['', 'abc', built.slug.slice(0, 31), `${built.slug.slice(0, 31)}${lastChar}`, built.slug.toUpperCase(), `${built.slug}a`, concept.id]) {
      expect(await getSampleBySlug(slug)).toBeNull();
      expect((await pdfRequest(slug)).status).toBe(404);
    }
    expect(await readPublicAsset(built.asset.id)).toBeNull();
    // The page source sets noindex.
    const { readFile } = await import('node:fs/promises');
    const page = await readFile(new URL('../../src/app/(public)/s/[slug]/page.tsx', import.meta.url), 'utf8');
    expect(page).toMatch(/robots:\s*\{\s*index:\s*false,\s*follow:\s*false/);
  });

  it('isolates workspaces: another workspace cannot read the sample or its concept', async () => {
    const a = await conceptReady({ name: 'Workspace A' });
    const built = await buildSample(a.ctx, a.concept.id);
    const b = await setupCreation({ name: 'Workspace B' });

    await expect(getConcept(b.ctx, a.concept.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(buildSample(b.ctx, a.concept.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(readAsset(b.ctx, built.asset.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);
    const overview = await ideasOverview(b.ctx);
    expect(overview).toMatchObject({ themes: [], concepts: [], requests: { permitted: 0, notPermitted: 0, ungrouped: 0 } });
    // Workspace B's scope sees none of A's concept rows.
    const seen = await b.ctx.db((tx) => tx.select().from(concepts));
    expect(seen).toHaveLength(0);
    const assetRows = await b.ctx.db((tx) => tx.select().from(assets).where(eq(assets.id, built.asset.id)));
    expect(assetRows).toHaveLength(0);
  });

  it('refuses a sample whose worked example does not add up', async () => {
    const { ctx, concept } = await conceptReady();
    registerSimulator('creation.sample', (input: SimulatorInput) => {
      const good = simulateSample(input);
      return { ...good, example: { ...good.example, steps: [{ label: 'Paint for two coats', expression: '365 * 2 / 350', result: 2.5, unit: 'gal' }] } };
    });
    await expect(buildSample(ctx, concept.id)).rejects.toBeInstanceOf(BlockedError);
    const fresh = await getConcept(ctx, concept.id);
    expect(fresh.sampleAssetId).toBeNull();
    const activity = await listActivity(ctx, { subject: { type: 'concept', id: concept.id } });
    expect(activity.some((e) => e.action === 'sample.blocked')).toBe(true);
  });

  it('records the software route with trial activation measured separately (N7)', async () => {
    const { ctx, concept } = await conceptReady();
    const marked = await markSoftwareRoute(ctx, concept.id);
    expect(marked.measurement).toEqual(SOFTWARE_MEASUREMENT);
    expect(SOFTWARE_MEASUREMENT.activationCountsAsRevenue).toBe(false);
    const overview = await ideasOverview(ctx);
    expect(overview.concepts[0]).toMatchObject({ route: 'software', measurement: { activationEvent: 'trial_activated' } });
    const built = await buildSample(ctx, concept.id);
    expect(built.content.route).toBe('software');
    expect(built.content.title).toMatch(/demo project/);
  });
});
