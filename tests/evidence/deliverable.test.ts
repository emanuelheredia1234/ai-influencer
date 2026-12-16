/** The file buyers receive: chosen by the owner from this product's uploaded files, logged. */
import { describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { createAsset, listActivity } from '@/server/core';
import { createProduct, getProduct, listDeliverableFiles, setProductDeliverable } from '@/server/evidence';
import { useTestDb as attachTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { importPlanner, setupEvidence } from './helpers';

attachTestDb();

describe('setProductDeliverable', () => {
  it('sets an uploaded file of the product and logs it', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product, imported } = await importPlanner(ctx, drain);
    const files = await listDeliverableFiles(ctx, product.id);
    const file = files.find((f) => f.sourceVersionId === imported.version.id)!;
    expect(file).toMatchObject({ label: 'Monday Map.pdf', mime: 'application/pdf' });

    const updated = await setProductDeliverable(ctx, product.id, file.assetId);
    expect(updated.deliverableAssetId).toBe(file.assetId);
    expect((await getProduct(ctx, product.id))!.deliverableAssetId).toBe(file.assetId);
    const entries = (await listActivity(ctx, { productId: product.id })).filter((a) => a.action === 'product.deliverable_set');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.detail).toMatchObject({ assetId: file.assetId, previousAssetId: null });

    // Setting the same file again changes nothing.
    await setProductDeliverable(ctx, product.id, file.assetId);
    expect((await listActivity(ctx, { productId: product.id })).filter((a) => a.action === 'product.deliverable_set')).toHaveLength(1);
  });

  it('refuses files of another product, other kinds, other workspaces, and non-owners', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const other = await createProduct(ctx, { name: 'Other planner' });
    const otherFile = await createAsset(ctx, { kind: 'source_file', label: 'other.pdf', bytes: Buffer.from('%PDF-1.4 other'), mime: 'application/pdf', productId: other.id });
    const image = await createAsset(ctx, { kind: 'photo', label: 'photo.png', bytes: Buffer.from('not really a png'), mime: 'image/png', productId: product.id });
    await expect(setProductDeliverable(ctx, product.id, otherFile.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(setProductDeliverable(ctx, product.id, image.id)).rejects.toBeInstanceOf(ValidationError);

    const foreign = await setupEvidence({ name: 'Another studio' });
    const foreignProduct = await createProduct(foreign.ctx, { name: 'Foreign' });
    const foreignFile = await createAsset(foreign.ctx, { kind: 'source_file', label: 'x.pdf', bytes: Buffer.from('%PDF-1.4 x'), mime: 'application/pdf', productId: foreignProduct.id });
    await expect(setProductDeliverable(ctx, product.id, foreignFile.id)).rejects.toBeInstanceOf(NotFoundError);

    const [mine] = await listDeliverableFiles(ctx, product.id);
    await expect(setProductDeliverable(asRole(ctx, 'editor'), product.id, mine!.assetId)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await getProduct(ctx, product.id))!.deliverableAssetId).toBeNull();
  });
});
