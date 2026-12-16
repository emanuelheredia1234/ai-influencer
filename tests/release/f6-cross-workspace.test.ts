/**
 * Release test F6: another workspace requests the PDF.
 * Expected: the read is denied, no download link is issued, and the access decision is logged
 * (REQUIREMENTS F6, E6, R2).
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { assets } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { issueDownloadLink, payMockCheckout, redeemDownloadToken } from '@/server/commerce';
import { listAccessLog, readAsset } from '@/server/core';
import { getProduct, listProducts } from '@/server/evidence';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { checkout, drain, setupShop } from '../commerce/helpers';
import { importPlanner, setupEvidence } from '../evidence/helpers';

attachTestDb({ postgres: true });

describe('release: F6 another workspace requests the PDF', () => {
  it('denies reading the uploaded file and logs the decision', async () => {
    const { ctx, drain: drainEvidence } = await setupEvidence({ name: 'Monday Map seller' });
    const { product, imported } = await importPlanner(ctx, drainEvidence);
    const [file] = await withSystem((tx) => tx.select().from(assets).where(eq(assets.sourceVersionId, imported.version.id)));
    expect(file).toBeDefined();

    const other = await createTestWorkspace({ name: 'Another studio', now: ctx.now });
    await expect(readAsset(other.ctx, file!.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await getProduct(other.ctx, product.id)).toBeNull();
    expect(await listProducts(other.ctx)).toEqual([]);
    const denied = (await listAccessLog(other.ctx, { decision: 'deny' })).find((e) => e.resourceId === file!.id);
    expect(denied).toMatchObject({ decision: 'deny', resourceType: 'asset' });
    // The owner still reads it.
    const own = await readAsset(ctx, file!.id, { purpose: 'download' });
    expect(own.bytes.length).toBeGreaterThan(0);
  });

  it('refuses a download link for another workspace’s order and logs the decision', async () => {
    const clock = fixedClock('2026-12-02T10:00:00.000Z');
    const shop = await setupShop(clock, { name: 'Seller shop' });
    const { orderId } = await checkout(shop, null);
    await payMockCheckout(orderId, {}, { now: clock.now });
    await drain(shop);

    const other = await setupShop(clock, { name: 'Other shop' });
    await expect(issueDownloadLink(other.ctx, orderId)).rejects.toMatchObject({ code: 'forbidden' });
    const log = await listAccessLog(other.ctx, { decision: 'deny' });
    expect(log.find((e) => e.resourceId === orderId)).toMatchObject({ reason: 'cross_workspace', action: 'download_link', resourceType: 'order' });
    await expect(redeemDownloadToken('not-a-real-token', { now: clock.now })).rejects.toMatchObject({ code: 'not_found' });
    // The seller's own link works.
    const link = await issueDownloadLink(shop.ctx, orderId);
    expect(link.url ?? link).toBeTruthy();
  });
});
