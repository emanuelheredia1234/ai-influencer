import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@/lib/errors';
import { readAsset } from '@/server/core';
import {
  decideClaim,
  getCurrentOfferVersion,
  getProduct,
  getProductRecord,
  importTextSource,
  listClaims,
  listProducts,
  listSampleAssets,
  openConflicts,
  resolveConflict,
  setCheckoutPrice,
} from '@/server/evidence';
import { withSystem } from '@/db/client';
import { assets } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { useTestDb } from '../helpers/db';
import { createTestWorkspace } from '../helpers/factories';
import { importPlanner, setupEvidence } from './helpers';

describe('evidence: cross-workspace isolation (F6, R2)', () => {
  useTestDb({ postgres: true });

  it('another workspace cannot see or change this workspace’s products, claims, conflicts or files', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported } = await importPlanner(ctx, drain);
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const claims = await listClaims(ctx, product.id);
    const [conflict] = await openConflicts(ctx, product.id);

    const other = await createTestWorkspace({ name: 'Other studio', now: ctx.now });
    const them = other.ctx;
    expect(await getProduct(them, product.id)).toBeNull();
    expect(await listProducts(them)).toEqual([]);
    await expect(getProductRecord(them, product.id)).rejects.toThrow(/not found/);
    expect(await getCurrentOfferVersion(them, product.id)).toBeNull();
    expect(await listClaims(them, product.id)).toEqual([]);
    expect(await openConflicts(them, product.id)).toEqual([]);
    expect(await listSampleAssets(them, product.id)).toEqual([]);
    await expect(decideClaim(them, claims[0]!.id, { action: 'approve' })).rejects.toThrow(/not found/);
    await expect(resolveConflict(them, conflict!.id, { chosenValue: '1500 USD' })).rejects.toThrow(/not found/);
    await expect(importTextSource(them, product.id, { label: 'x', text: 'planted text' })).rejects.toThrow(/not found/);

    const [file] = await withSystem((tx) => tx.select().from(assets).where(eq(assets.sourceVersionId, imported.version.id)));
    await expect(readAsset(them, file!.id, { purpose: 'download' })).rejects.toThrow(ForbiddenError);
    expect((await openConflicts(ctx, product.id))[0]!.status).toBe('open');
  });
});
