import { afterEach, describe, expect, it } from 'vitest';
import { getValidApproval, listApprovals } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import {
  approvePublication,
  createPublication,
  editPublication,
  getPublication,
  listAccounts,
  releasePublication,
  runAccessTest,
} from '@/server/distribution';
import { useTestDb } from '../helpers/db';
import { advance, drain, resetProvider, setupDistribution, type DistributionSetup } from './helpers';

function exportInput(s: DistributionSetup, over: Record<string, unknown> = {}) {
  return {
    creativeId: s.worked.id,
    connectedAccountId: null,
    channel: 'tiktok' as const,
    placementCode: 'P1',
    mode: 'export' as const,
    title: 'Plan Thursday dinner first',
    postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
    destinationUrl: s.destination,
    ...over,
  };
}

async function errorOf(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected a failure');
}

describe('distribution: publications (C5, D1, D3, D4)', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('binds the approval to the content hash; a material edit expires it and blocks release', async () => {
    const s = await setupDistribution();
    const { publication, approval, link } = await createPublication(s.ctx, exportInput(s));
    expect(publication.status).toBe('awaiting_approval');
    expect(approval.contentHash).toBe(publication.contentHash);
    expect(link).toMatchObject({ kind: 'placement', creativeId: s.worked.id, publicationId: publication.id, placement: 'P1' });
    expect(publication.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);

    const approved = await approvePublication(s.ctx, publication.id);
    expect(approved.status).toBe('approved');
    expect(await getValidApproval(s.ctx, 'publication', publication.id, publication.contentHash)).not.toBeNull();

    const { publication: edited, changed } = await editPublication(s.ctx, publication.id, { postText: 'Plan dinner first. Ad for Monday Map • AI presenter' });
    expect(changed).toBe(true);
    expect(edited.contentHash).not.toBe(publication.contentHash);
    expect(edited.status).toBe('awaiting_approval');
    const history = await listApprovals(s.ctx, { subject: { type: 'publication', id: publication.id } });
    expect(history.find((a) => a.id === approval.id)!.status).toBe('expired');
    expect(history.some((a) => a.status === 'requested' && a.contentHash === edited.contentHash)).toBe(true);
    expect((await errorOf(releasePublication(s.ctx, publication.id))).code).toBe('not_approved');

    // The same edit again changes nothing and keeps the pending request.
    expect((await editPublication(s.ctx, publication.id, { postText: 'Plan dinner first. Ad for Monday Map • AI presenter' })).changed).toBe(false);

    await approvePublication(s.ctx, publication.id);
    const exported = await releasePublication(s.ctx, publication.id);
    expect(exported.status).toBe('exported');
    expect(s.log.uploads).toHaveLength(0);
  });

  it('refuses a second live publication of the same render to the same account and placement (C5)', async () => {
    const s = await setupDistribution();
    await createPublication(s.ctx, exportInput(s));
    const err = await errorOf(createPublication(s.ctx, exportInput(s)));
    expect(err.code).toBe('conflict');
    // Another placement is a different release.
    const other = await createPublication(s.ctx, exportInput(s, { placementCode: 'P2' }));
    expect(other.publication.status).toBe('awaiting_approval');
  });

  it('runs the three disclosure checks independently (D4)', async () => {
    const s = await setupDistribution();
    const { publication } = await createPublication(s.ctx, exportInput(s, { disclosure: { aiGenerated: false } }));
    const detail = (await getPublication(s.ctx, publication.id))!;
    expect(detail.disclosure.map((c) => [c.key, c.ok])).toEqual([
      ['fictional_presenter', false],
      ['commercial_relationship', true],
      ['claims_verified', true],
    ]);
    expect((await errorOf(approvePublication(s.ctx, publication.id))).code).toBe('disclosure_incomplete');

    const own = await createPublication(s.ctx, exportInput(s, { placementCode: 'P3', disclosure: { commercial: 'none' } }));
    const checks = (await getPublication(s.ctx, own.publication.id))!.disclosure;
    expect(checks.find((c) => c.key === 'commercial_relationship')!.ok).toBe(false);
    expect(checks.find((c) => c.key === 'fictional_presenter')!.ok).toBe(true);
  });

  it('refuses direct publishing until a private access test proves the account (D1)', async () => {
    const s = await setupDistribution();
    const yt = s.account('youtube');
    expect(yt.directPublish).toBeNull();
    const err = await errorOf(createPublication(s.ctx, { ...exportInput(s), channel: 'youtube', connectedAccountId: yt.id, mode: 'direct' }));
    expect(err.code).toBe('access_not_proven');
    expect(s.log.uploads).toHaveLength(0);

    const started = await runAccessTest(s.ctx, yt.id, { renderId: s.render.id });
    expect(started.mode).toBe('privacyStatus=private');
    await drain(s.ctx, s.clock);
    expect(s.log.uploads).toHaveLength(1);
    expect(s.log.uploads[0]).toMatchObject({ accessTest: true, isAiGenerated: true, externalId: started.publication.id, requestId: started.publication.idempotencyKey });
    // Not proven until the returned status is verified.
    expect((await listAccounts(s.ctx)).find((a) => a.id === yt.id)!.directPublish).toBeNull();

    await advance(s, 90_000);
    const proven = (await listAccounts(s.ctx)).find((a) => a.id === yt.id)!;
    expect(proven.directPublish).toMatchObject({ publicationId: started.publication.id });
    expect(proven.lastTest).toMatchObject({ ok: true });
    expect(proven.lastTest!.note).toContain('private');
    const test = (await getPublication(s.ctx, started.publication.id))!.publication;
    expect(test.status).toBe('published');
    expect(test.providerResult.accessTest).toMatchObject({ ok: true, visibility: 'private', status: 'published' });

    const { publication } = await createPublication(s.ctx, { ...exportInput(s), channel: 'youtube', connectedAccountId: yt.id, mode: 'direct' });
    expect(publication.status).toBe('awaiting_approval');
    expect(publication.placement).toBe('channel_profile_link');
  });

  it('refuses the access test on Instagram and points to the export', async () => {
    const s = await setupDistribution();
    const ig = s.account('instagram');
    const err = await errorOf(runAccessTest(s.ctx, ig.id, { renderId: s.render.id }));
    expect(err.code).toBe('access_test_unsupported');
    expect(err.message).toMatch(/no private or draft mode/);
    expect(err.message).toMatch(/export/);
    expect(s.log.uploads).toHaveLength(0);
    expect((await listAccounts(s.ctx)).find((a) => a.id === ig.id)!.directPublish).toBeNull();
  });

  it('releases once: a repeated release and a re-run job send one upload', async () => {
    const s = await setupDistribution();
    const yt = s.account('youtube');
    await runAccessTest(s.ctx, yt.id, { renderId: s.render.id });
    await advance(s, 90_000);
    expect(s.log.uploads).toHaveLength(1);

    const { publication } = await createPublication(s.ctx, { ...exportInput(s), channel: 'youtube', connectedAccountId: yt.id, mode: 'direct' });
    await approvePublication(s.ctx, publication.id);
    const first = await releasePublication(s.ctx, publication.id);
    const second = await releasePublication(s.ctx, publication.id);
    expect([first.status, second.status]).toEqual(['queued', 'queued']);
    await drain(s.ctx, s.clock);

    // The job runs again (a retry after a lost lease): it finds the send claimed and does not post.
    const { handleRelease } = await import('@/server/distribution/release');
    const { asSystem } = await import('../helpers/factories');
    const job = { payload: { publicationId: publication.id } } as unknown as Parameters<typeof handleRelease>[0];
    await handleRelease(job, asSystem(s.ctx));
    await handleRelease(job, asSystem(s.ctx));
    await advance(s, 90_000);
    const posts = s.log.uploads.filter((u) => u.externalId === publication.id);
    expect(posts).toHaveLength(1);
    const done = (await getPublication(s.ctx, publication.id))!.publication;
    expect(done.status).toBe('published');
    expect(done.providerRequestId).toBe(publication.idempotencyKey);
    expect(done.platformUrl).toMatch(/^https:\/\//);
    expect(done.platformPostId).toBeTruthy();
  });
});
