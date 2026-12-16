/**
 * Release test F5: the provider times out after publication.
 * Expected: reconcile by post or request id before any retry; when the result stays unclear,
 * hold for human review. Nothing is ever sent twice (REQUIREMENTS F5, D3).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { listAttention } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import { approvePublication, createPublication, getPublication, releasePublication, runAccessTest } from '@/server/distribution';
import { scriptPublishingSimulator } from '@/server/providers/publishing';
import { useTestDb as attachTestDb } from '../helpers/db';
import { advance, drain, notFound, recordProvider, resetProvider, setupDistribution, timeoutAfterSend, type DistributionSetup } from '../distribution/helpers';

attachTestDb({ postgres: true });

afterEach(() => {
  resetProvider();
  setVideoRendererOverride(null);
});

async function approvedPost(s: DistributionSetup) {
  const youtube = s.account('youtube');
  await runAccessTest(s.ctx, youtube.id, { renderId: s.render.id });
  await advance(s, 120_000);
  const { publication } = await createPublication(s.ctx, {
    creativeId: s.worked.id,
    connectedAccountId: youtube.id,
    channel: 'youtube',
    placementCode: 'P1',
    mode: 'direct',
    title: 'Plan Thursday dinner first',
    postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
    destinationUrl: s.destination,
  });
  await approvePublication(s.ctx, publication.id);
  return publication;
}

describe('release: F5 provider timeout after publication', () => {
  it('reconciles by request id: the post is found, recorded once and never re-sent', async () => {
    const s = await setupDistribution({ name: 'F5 found' });
    const pub = await approvedPost(s);
    await scriptPublishingSimulator(s.ctx, { nextUpload: 'timeout_after_accept' });
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    expect((await getPublication(s.ctx, pub.id))!.publication).toMatchObject({ status: 'publishing', providerResult: expect.objectContaining({ outcomeUnknown: true }) });

    await advance(s, 3 * 60_000);
    const row = (await getPublication(s.ctx, pub.id))!.publication;
    expect(row.status).toBe('published');
    expect(row.providerResult).toMatchObject({ outcomeUnknown: false, foundBy: 'request_id' });
    expect(s.log.uploads.filter((u) => u.externalId === pub.id)).toHaveLength(1);
  });

  it('when nothing can be found, the post is held as unclear for a person, with a REVIEW item; still sent once', async () => {
    const s = await setupDistribution({ name: 'F5 unclear' });
    const pub = await approvedPost(s);
    const log = recordProvider(() => ({
      uploadVideo: async (req) => {
        log.uploads.push(req);
        throw timeoutAfterSend();
      },
      getStatus: async () => {
        throw notFound();
      },
      findByExternalId: async () => null,
    }));
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    await advance(s, 20 * 60_000, 30_000);

    const detail = (await getPublication(s.ctx, pub.id))!;
    expect(detail.unclear).toBe(true);
    expect(detail.publication.status).toBe('on_hold');
    expect(detail.holds.map((h) => h.reasonCode)).toEqual(['outcome_unclear']);
    const item = (await listAttention(s.ctx, { status: 'open' })).find((i) => i.subjectId === pub.id && i.code === 'publication_unclear');
    expect(item).toMatchObject({ kind: 'review', title: 'Publication outcome unclear' });
    expect(log.uploads.filter((u) => u.externalId === pub.id)).toHaveLength(1);
  });
});
