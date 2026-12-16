import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog, assets } from '@/db/schema';
import { BlockedError, ForbiddenError } from '@/lib/errors';
import { activeHolds, createAsset, readPublicAsset, setDependencies } from '@/server/core';
import {
  getCurrentOfferVersion,
  grantRights,
  hasActiveGrant,
  listRights,
  listSampleAssets,
  makeSamplePublic,
  renderSamplePage,
  revokeRights,
} from '@/server/evidence';
import { readImageSize } from '@/server/media';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestPresenterVersion, createTestScriptRevision } from '../helpers/records';
import { importPlanner, setupEvidence } from './helpers';

const OWNER_GRANT = { grantor: 'Owner', source: 'Owner confirmation in setup', allowedUse: 'Public previews in ads and on the landing page' };

describe('evidence: rights (P3, E6, I2, L6)', () => {
  useTestDb({ postgres: true });

  it('the owner permits two sample pages; only those become public sample images', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    await expect(grantRights(asRole(ctx, 'editor'), { kind: 'sample_pages', productId: product.id, pages: [2, 4], ...OWNER_GRANT })).rejects.toThrow(ForbiddenError);

    const { grant, samples } = await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4, 2], ...OWNER_GRANT });
    expect(grant).toMatchObject({ subjectType: 'sample_pages', status: 'active', productId: product.id });
    expect(grant.detail.pages).toEqual([2, 4]);
    expect(samples.map((a) => [a.pageNo, a.publicOk, a.rightsGrantId])).toEqual([
      [2, true, grant.id],
      [4, true, grant.id],
    ]);
    const size = readImageSize((await readPublicAsset(samples[1]!.id))!.bytes);
    expect(size?.width).toBe(1080);

    const listed = await listSampleAssets(ctx, product.id);
    expect(listed.map((s) => s.page)).toEqual([2, 4]);
    expect(await hasActiveGrant(ctx, { kind: 'sample_pages', productId: product.id, page: 4 })).toBe(true);
    expect(await hasActiveGrant(ctx, { kind: 'sample_pages', productId: product.id, page: 5 })).toBe(false);
    expect((await getCurrentOfferVersion(ctx, product.id))!.allowedPreview.pages).toEqual([2, 4]);

    // A crop of a permitted page is public too, and repeating it returns the same asset.
    const crop = await renderSamplePage(ctx, { productId: product.id, page: 4, crop: { x: 0.05, y: 0.1, w: 0.9, h: 0.5 } });
    expect(crop.publicOk).toBe(true);
    expect((await renderSamplePage(ctx, { productId: product.id, page: 4, crop: { x: 0.05, y: 0.1, w: 0.9, h: 0.5 } })).id).toBe(crop.id);

    // The paid file itself stays private.
    const files = await withSystem((tx) => tx.select().from(assets).where(eq(assets.kind, 'source_file')));
    expect(files.every((f) => !f.publicOk)).toBe(true);
  });

  it('missing rights block a public sample (I2)', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    await expect(renderSamplePage(ctx, { productId: product.id, page: 4 })).rejects.toMatchObject({ code: 'missing_rights' });

    await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
    await expect(renderSamplePage(ctx, { productId: product.id, page: 5 })).rejects.toThrow(BlockedError);

    const stray = await createAsset(ctx, { kind: 'sample_page', label: 'page 6', bytes: Buffer.from('png'), mime: 'image/png', productId: product.id, pageNo: 6 });
    await expect(makeSamplePublic(ctx, stray.id)).rejects.toMatchObject({ code: 'missing_rights' });
    expect((await listSampleAssets(ctx, product.id)).map((s) => s.page)).toEqual([4]);
  });

  it('revoking a grant withdraws its samples and holds every dependent campaign item, nothing else', async () => {
    const { ctx, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const { grant, samples } = await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT });
    const voice = await grantRights(ctx, { kind: 'voice', subjectType: 'presenter_version', subjectId: await createTestPresenterVersion(ctx), grantor: 'Voice studio', source: 'License #42', allowedUse: 'Narration' });

    const campaign = await createTestCampaign(ctx, product.id);
    const usesSample = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'approved');
    const usesVoice = await createTestScriptRevision(ctx, await createTestCreative(ctx, campaign), 'approved');
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: usesSample }, [{ type: 'asset', id: samples[0]!.id }]);
    await setDependencies(ctx, { dependentType: 'campaign', dependentId: campaign }, [{ type: 'rights_grant', id: grant.id }]);
    await setDependencies(ctx, { dependentType: 'script_revision', dependentId: usesVoice }, [{ type: 'rights_grant', id: voice.grant.id }]);

    const result = await revokeRights(ctx, grant.id, 'The owner withdrew the preview permission.');
    expect(result.grant.status).toBe('revoked');
    expect(result.heldCount).toBe(2);
    expect((await activeHolds(ctx, 'campaign', campaign)).map((h) => h.reasonCode)).toEqual(['rights_revoked']);
    expect((await activeHolds(ctx, 'script_revision', usesSample)).map((h) => h.reasonCode)).toEqual(['rights_revoked']);
    expect(await activeHolds(ctx, 'script_revision', usesVoice)).toEqual([]);

    expect(await readPublicAsset(samples[0]!.id)).toBeNull();
    expect(await listSampleAssets(ctx, product.id)).toEqual([]);
    expect(await hasActiveGrant(ctx, { kind: 'sample_pages', productId: product.id, page: 4 })).toBe(false);
    expect(await hasActiveGrant(ctx, { kind: 'voice', subjectType: 'presenter_version', subjectId: voice.grant.subjectId })).toBe(true);
    expect((await getCurrentOfferVersion(ctx, product.id))!.allowedPreview.pages).toEqual([]);
    expect((await listRights(ctx, { productId: product.id })).map((r) => r.status)).toEqual(['revoked']);
  });

  it('an expired grant no longer counts', async () => {
    const { ctx, clock, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    await grantRights(ctx, { kind: 'music', productId: product.id, subjectType: 'asset', subjectId: 'ast_music', grantor: 'Library', source: 'License', allowedUse: 'Background', expiresAt: new Date(clock.now().getTime() + 1000) });
    expect(await hasActiveGrant(ctx, { kind: 'music', subjectId: 'ast_music' })).toBe(true);
    clock.advance(2000);
    expect(await hasActiveGrant(ctx, { kind: 'music', subjectId: 'ast_music' })).toBe(false);
  });

  it('a sample page whose grant has passed its expiry is not served, even before the sweep withdraws it', async () => {
    const { ctx, clock, drain } = await setupEvidence();
    const { product } = await importPlanner(ctx, drain);
    const { samples } = await grantRights(ctx, { kind: 'sample_pages', productId: product.id, pages: [4], ...OWNER_GRANT, expiresAt: new Date(clock.now().getTime() + 60_000) });
    const sample = samples[0]!;
    expect((await readPublicAsset(sample.id, { now: clock.now() }))?.asset.id).toBe(sample.id);

    clock.advance(120_000);
    // Nothing has withdrawn it yet: the asset row still says public, but the expired grant wins.
    const [row] = await withSystem((tx) => tx.select().from(assets).where(eq(assets.id, sample.id)));
    expect(row!.publicOk).toBe(true);
    expect(await readPublicAsset(sample.id, { now: clock.now() })).toBeNull();
    // The refusal is logged like any other public denial.
    const denied = await withSystem((tx) => tx.select().from(accessLog).where(eq(accessLog.resourceId, sample.id)));
    expect(denied.map((r) => [r.decision, r.reason])).toEqual([['deny', 'rights_lapsed']]);
  });
});
