import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { sources } from '@/db/schema';
import { DAY } from '@/lib/time';
import { activeHolds, listAttention, setDependencies } from '@/server/core';
import {
  createProduct,
  getCurrentOfferVersion,
  getProductRecord,
  importUrlSource,
  listClaims,
  listProducts,
  recheckBeforeRelease,
  refreshSource,
} from '@/server/evidence';
import { FetchBlockedError } from '@/server/media';
import { useTestDb } from '../helpers/db';
import { createTestCampaign, createTestCreative, createTestScriptRevision } from '../helpers/records';
import { resetPages, servePages, setupEvidence } from './helpers';

const URL = 'https://corefit.example.com/program';

function page(opts: { price?: string; weeks?: string } = {}): string {
  return `<!doctype html><html><head><title>CoreFit30</title></head><body><main>
<h1>CoreFit30</h1>
<p>Learn a 30-day core routine you can do at home in ten minutes a day.</p>
<h2>What you get</h2>
<p>What is included: ${opts.weeks ?? '4 weekly plans'}, 30 follow-along videos, a printable tracker.</p>
<h2>Price</h2>
<p>One payment of ${opts.price ?? '$29'}.</p>
</main></body></html>`;
}

async function corefit() {
  const s = await setupEvidence();
  servePages({ [URL]: page() });
  const product = await createProduct(s.ctx, { name: 'CoreFit30', mode: 'promotion', kind: 'software' });
  const imported = await importUrlSource(s.ctx, product.id, URL);
  await s.drain();
  const offer = (await getCurrentOfferVersion(s.ctx, product.id))!;
  return { ...s, product, imported, offer };
}

describe('evidence: change watch (E4, L6)', () => {
  useTestDb({ postgres: true });
  afterEach(() => resetPages());

  it('imports a public page with URL locators', async () => {
    const { offer, imported } = await corefit();
    expect(imported.source).toMatchObject({ kind: 'url', role: 'page', url: URL });
    expect(offer.priceMinor).toBe(2900);
    expect(offer.fieldEvidence.price?.locator.url).toBe(URL);
    expect(offer.contents).toContain('4 weekly plans');
  });

  it('an unchanged page is a no-op; a material change holds only the dependents of the changed field', async () => {
    const { ctx, clock, product, offer, imported } = await corefit();
    const campaign = await createTestCampaign(ctx, product.id);
    const onContents = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'draft');
    const onTask = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'draft');
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: onContents }, [{ type: 'offer_field', id: offer.id, key: 'contents' }]);
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: onTask }, [{ type: 'offer_field', id: offer.id, key: 'task' }]);

    clock.advance(DAY);
    const same = await refreshSource(ctx, imported.source.id);
    expect(same.status).toBe('unchanged');

    servePages({ [URL]: page({ weeks: '3 weekly plans' }) });
    clock.advance(DAY);
    const changed = await refreshSource(ctx, imported.source.id);
    expect(changed.status).toBe('changed');
    expect(changed.changedFields).toEqual(['contents']);
    expect(changed.versionId).not.toBe(imported.version.id);
    expect((await activeHolds(ctx, 'script_revision', onContents)).map((h) => h.reasonCode)).toEqual(['source_changed']);
    expect(await activeHolds(ctx, 'script_revision', onTask)).toEqual([]);

    const record = await getProductRecord(ctx, product.id);
    expect(record.health).toBe('changed');
    expect(record.sources[0]!.versionCount).toBe(2);
    expect((await listAttention(ctx)).find((a) => a.code === 'source_changed')?.body).toContain('One draft is on hold');
  });

  it('a failed refresh keeps the last version visible, marks claims stale and shows failed', async () => {
    const { ctx, clock, drain, product, imported } = await corefit();
    await drain();
    const before = await listClaims(ctx, product.id);
    expect(before.some((c) => c.evidence.length > 0)).toBe(true);

    servePages({ [URL]: new FetchBlockedError('timeout', 'The page did not answer within 10 seconds.') });
    clock.advance(DAY);
    const outcome = await refreshSource(ctx, imported.source.id);
    expect(outcome.status).toBe('failed');

    const record = await getProductRecord(ctx, product.id);
    expect(record.health).toBe('failed');
    expect(record.sources[0]!.current?.id).toBe(imported.version.id);
    expect(record.sources[0]!.source.lastError).toContain('did not answer');
    const after = await listClaims(ctx, product.id);
    for (const claim of after.filter((c) => c.evidence.length > 0)) expect(claim.evidenceStatus).toBe('stale');
    expect(record.staleClaims.length).toBeGreaterThan(0);
    expect((await listAttention(ctx)).find((a) => a.code === 'source_refresh_failed')?.body).toContain('The last reviewed version stays visible');

    // A later clean check brings the claims back.
    servePages({ [URL]: page() });
    clock.advance(DAY);
    expect((await refreshSource(ctx, imported.source.id)).status).toBe('unchanged');
    expect((await getProductRecord(ctx, product.id)).health).toBe('current');
    expect((await listClaims(ctx, product.id)).filter((c) => c.evidenceStatus === 'stale')).toEqual([]);
  });

  it('a web source not checked within the refresh interval is overdue', async () => {
    const { ctx, clock, product } = await corefit();
    clock.advance(8 * DAY);
    const [summary] = await listProducts(ctx);
    expect(summary!.product.id).toBe(product.id);
    expect(summary!.health).toBe('overdue');
  });

  it('recheckBeforeRelease reports changes, failures and open price conflicts', async () => {
    const { ctx, product, imported } = await corefit();
    expect(await recheckBeforeRelease(ctx, { productId: product.id })).toEqual({ ok: true, changes: [] });

    servePages({ [URL]: page({ price: '$39' }) });
    const result = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(result.ok).toBe(false);
    expect(result.changes[0]).toMatchObject({ kind: 'source_changed', sourceId: imported.source.id });
    expect(result.changes[0]!.fields).toContain('price');

    servePages({});
    const failed = await recheckBeforeRelease(ctx, { productId: product.id });
    expect(failed.changes.map((c) => c.kind)).toContain('refresh_failed');
    const [row] = await withSystem((tx) => tx.select().from(sources).where(eq(sources.id, imported.source.id)));
    expect(row!.status).toBe('failed');
  });

  it('respects the workspace allowlist of import hosts', async () => {
    const s = await setupEvidence({ settings: { allowedImportHosts: ['shop.example.com'] } });
    resetPages();
    const product = await createProduct(s.ctx, { name: 'CoreFit30', mode: 'promotion', kind: 'software' });
    await expect(importUrlSource(s.ctx, product.id, URL)).rejects.toThrow(/approved import hosts/);
    await expect(importUrlSource(s.ctx, product.id, 'http://127.0.0.1/admin')).rejects.toThrow();
  });
});
