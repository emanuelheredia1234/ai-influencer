/**
 * Review finding (distribution, F5): Upload-Post reports a platform row as failed with
 * `error_code: upload_interrupted` (research §4.3 step 5 / §9.2: "Outcome unknown: the post may
 * exist. Never auto-retry. Check the account first."). The adapter classifies it correctly
 * (`retry: 'after_reconcile'`), but the release flow then treats it like a plain refusal:
 *
 * - the publication becomes `failed` (not `unclear` + held for a person, as F5 requires when the
 *   result is unclear), and
 * - the owner's queue says "... The post may exist: check the account before anything else.
 *   Nothing was posted on this platform. Fix the cause and prepare a new publication." — it
 *   tells the owner both that the post may exist and that nothing was posted, and invites a
 *   second post of something that may already be live.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { listAttention } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import { approvePublication, createPublication, getPublication, releasePublication, runAccessTest } from '@/server/distribution';
import type { UploadStatus } from '@/server/providers/publishing';
import { useTestDb as attachTestDb } from '../helpers/db';
import { advance, drain, recordProvider, resetProvider, setupDistribution } from '../distribution/helpers';

describe('flows/distribution: an interrupted upload is an unclear outcome, not a failure', () => {
  attachTestDb();
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('holds the publication for a person and never says "nothing was posted"', async () => {
    const s = await setupDistribution({ name: 'Interrupted studio' });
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

    // Upload-Post accepted the upload; its status then reports the platform as interrupted.
    const log = recordProvider((sim) => ({
      getStatus: async (ref): Promise<UploadStatus> => {
        const requestId = 'requestId' in ref ? ref.requestId : 'unknown';
        return {
          requestId,
          externalId: publication.id,
          overall: 'completed',
          providerStatus: 'completed',
          perPlatform: [
            { platform: 'youtube', state: 'failed', postUrl: null, postId: null, errorCode: 'upload_interrupted', errorMessage: 'Upload interrupted', retry: 'after_reconcile', warnings: [], postIdPending: false },
          ],
          raw: {},
        };
      },
      findByExternalId: sim.findByExternalId,
    }));
    await releasePublication(s.ctx, publication.id);
    await drain(s.ctx, s.clock);
    await advance(s, 5 * 60_000);

    const detail = (await getPublication(s.ctx, publication.id))!;
    const items = (await listAttention(s.ctx, { status: 'open' })).filter((i) => i.subjectId === publication.id);
    const bodies = items.map((i) => `${i.code}: ${i.body}`).join('\n');
    // Sent once, never again.
    expect(log.uploads.filter((u) => u.externalId === publication.id)).toHaveLength(1);
    expect(bodies).not.toMatch(/Nothing was posted/);
    // F5: an unclear result is held for human review.
    expect({ status: detail.publication.status, unclear: detail.unclear }).toEqual({ status: 'on_hold', unclear: true });
  });
});
