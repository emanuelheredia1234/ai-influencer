import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets, sourceVersions } from '@/db/schema';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { listAttention, listJobs } from '@/server/core';
import {
  createProduct,
  getProductRecord,
  importFileSource,
  importTextSource,
  listSegments,
  listSources,
  scannedPagesOf,
} from '@/server/evidence';
import { SAMPLE_PLANNER } from '@/server/media';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { importPlanner, scannedPdf, setupEvidence } from './helpers';

describe('evidence: source import (E1)', () => {
  useTestDb({ postgres: true });

  it('imports the sample planner PDF into a dated, hashed version with page locators', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported, bytes } = await importPlanner(ctx, drain);

    expect(imported.created).toBe(true);
    expect(imported.jobId).toBeTruthy();
    const [version] = await withSystem((tx) => tx.select().from(sourceVersions).where(eq(sourceVersions.id, imported.version.id)));
    expect(version!.pageCount).toBe(SAMPLE_PLANNER.pageCount);
    expect(version!.extractionStatus).toBe('ok');
    expect(version!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(version!.fetchedAt.toISOString()).toBe('2026-12-10T17:00:00.000Z');
    expect(version!.byteSize).toBe(bytes.length);
    expect(version!.detectedPrices).toEqual([expect.objectContaining({ amountMinor: 1200, currency: 'USD', locator: { page: 1, line: 5 } })]);

    const segments = await listSegments(ctx, imported.version.id);
    expect(segments.length).toBeGreaterThan(20);
    expect(segments.every((s) => typeof s.locator.page === 'number' && typeof s.locator.line === 'number')).toBe(true);
    expect(segments.find((s) => s.text.includes('Dinner  |  Errands'))?.locator.page).toBe(4);
    expect(segments.find((s) => s.text.startsWith('Monday Map\nPrintable weekly planner\nEdition 2'))?.locator).toEqual({ page: 1, line: 1 });

    // The original bytes are a private asset of this product.
    const stored = await withSystem((tx) => tx.select().from(assets).where(eq(assets.sourceVersionId, imported.version.id)));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'source_file', publicOk: false, productId: product.id, mime: 'application/pdf' });

    const record = await getProductRecord(ctx, product.id);
    expect(record.sources).toHaveLength(1);
    expect(record.lastSuccessfulRefreshAt?.toISOString()).toBe('2026-12-10T17:00:00.000Z');
  });

  it('parses files in the source.import job, not in the request', async () => {
    const { ctx } = await setupEvidence();
    const product = await createProduct(ctx, { name: 'Monday Map', mode: 'promotion', kind: 'document' });
    const { buildSamplePlannerPdf } = await import('@/server/media');
    const imported = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes: await buildSamplePlannerPdf() });
    expect(await listSegments(ctx, imported.version.id)).toHaveLength(0);
    const jobs = await listJobs(ctx, {});
    expect(jobs.map((j) => [j.type, j.status])).toEqual([['source.import', 'queued']]);
  });

  it('re-importing identical bytes is a no-op', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported, bytes } = await importPlanner(ctx, drain);
    const again = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes });
    expect(again.created).toBe(false);
    expect(again.version.id).toBe(imported.version.id);
    expect(again.jobId).toBeNull();
    const files = await withSystem((tx) => tx.select().from(assets).where(and(eq(assets.productId, product.id), eq(assets.kind, 'source_file'))));
    expect(files).toHaveLength(1);
    expect((await listSources(ctx, product.id))).toHaveLength(1);
  });

  it('a new edition of the same file becomes version 2 of the same source', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported } = await importPlanner(ctx, drain);
    const { buildSamplePlannerPdf } = await import('@/server/media');
    const next = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes: await buildSamplePlannerPdf({ edition: 3 }) });
    expect(next.created).toBe(true);
    expect(next.source.id).toBe(imported.source.id);
    expect(next.version.versionNo).toBe(2);
  });

  it('flags a scanned page and never guesses its text', async () => {
    const { ctx, drain } = await setupEvidence();
    const product = await createProduct(ctx, { name: 'Garden Journal', mode: 'promotion', kind: 'document' });
    const imported = await importFileSource(ctx, product.id, { filename: 'garden.pdf', bytes: await scannedPdf() });
    await drain();
    const [version] = await withSystem((tx) => tx.select().from(sourceVersions).where(eq(sourceVersions.id, imported.version.id)));
    expect(version!.extractionStatus).toBe('needs_review');
    expect(scannedPagesOf(version!)).toEqual([2]);
    const segments = await listSegments(ctx, imported.version.id);
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.every((s) => s.locator.page === 1)).toBe(true);
    const attention = await listAttention(ctx);
    expect(attention.find((a) => a.code === 'source_scanned')?.body).toContain('Page 2 of "garden.pdf" is an image without text');
  });

  it('refuses files whose bytes are not an allowed type, or whose name lies about them', async () => {
    const { ctx } = await setupEvidence();
    const product = await createProduct(ctx, { name: 'Monday Map', mode: 'promotion', kind: 'document' });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await expect(importFileSource(ctx, product.id, { filename: 'planner.pdf', bytes: png })).rejects.toThrow(ValidationError);
    const { buildSamplePlannerPdf } = await import('@/server/media');
    await expect(importFileSource(ctx, product.id, { filename: 'planner.docx', bytes: await buildSamplePlannerPdf() })).rejects.toThrow(/ends in \.docx/);
    await expect(importFileSource(ctx, product.id, { filename: 'empty.pdf', bytes: Buffer.alloc(0) })).rejects.toThrow(/empty/);
  });

  it('viewers cannot import', async () => {
    const { ctx } = await setupEvidence();
    const product = await createProduct(ctx, { name: 'Monday Map', mode: 'promotion', kind: 'document' });
    await expect(importTextSource(asRole(ctx, 'viewer'), product.id, { label: 'Notes', text: 'Hello there' })).rejects.toThrow(ForbiddenError);
  });

  it('pasted text becomes located segments at once and queues an offer extraction', async () => {
    const { ctx } = await setupEvidence();
    const product = await createProduct(ctx, { name: 'Notes', mode: 'promotion', kind: 'document' });
    const result = await importTextSource(ctx, product.id, { label: 'Product notes', text: '# Pricing\nThe guide costs $19.\n\n# Contents\nWhat is included: 3 templates.' });
    expect(result.created).toBe(true);
    const segments = await listSegments(ctx, result.version.id);
    expect(segments.map((s) => s.locator)).toEqual([
      { section: 'Pricing', line: 1 },
      { section: 'Pricing', line: 2 },
      { section: 'Contents', line: 4 },
      { section: 'Contents', line: 5 },
    ]);
    expect(result.version.detectedPrices[0]).toMatchObject({ amountMinor: 1900, currency: 'USD' });
    const jobs = await listJobs(ctx, {});
    expect(jobs.map((j) => j.type)).toEqual(['offer.extract']);
    const again = await importTextSource(ctx, product.id, { label: 'Product notes', text: '# Pricing\nThe guide costs $19.\n\n# Contents\nWhat is included: 3 templates.' });
    expect(again.created).toBe(false);
  });
});
