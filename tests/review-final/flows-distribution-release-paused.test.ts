/**
 * Review finding (W3 pause × distribution): the owner releases an approved post, then pauses
 * marketing before the release job ran. The pause cancels the queued `publication.release`
 * job ("Cancelled jobs stay cancelled; start the work again deliberately"), but the publication
 * row stays `queued`. After resume, starting it again is impossible: `releasePublication`
 * returns early for a `queued` publication without queueing anything, and no job is left to
 * send it. The post can never go out (nor be edited: only draft / awaiting approval / approved
 * publications are editable).
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { jobs } from '@/db/schema';
import { pauseWorkspace, resumeWorkspace } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import { approvePublication, createPublication, getPublication, releasePublication, runAccessTest } from '@/server/distribution';
import { useTestDb as attachTestDb } from '../helpers/db';
import { advance, resetProvider, setupDistribution } from '../distribution/helpers';

describe('flows/distribution: a release cancelled by a pause can be started again', () => {
  attachTestDb();
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('pause before the release job ran → resume → release again sends the post once', async () => {
    const s = await setupDistribution({ name: 'Pause release studio' });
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
    await releasePublication(s.ctx, publication.id); // queued, job not run yet

    await pauseWorkspace(s.ctx, 'Checking the offer');
    await resumeWorkspace(s.ctx);
    await releasePublication(s.ctx, publication.id).catch(() => undefined); // start it again deliberately
    await advance(s, 5 * 60_000);

    const detail = (await getPublication(s.ctx, publication.id))!;
    const releaseJobs = await withSystem((tx) =>
      tx.select({ status: jobs.status }).from(jobs).where(and(eq(jobs.workspaceId, s.ctx.workspaceId), eq(jobs.type, 'publication.release'))),
    );
    const state = { status: detail.publication.status, sent: s.log.uploads.filter((u) => u.externalId === publication.id).length, releaseJobs: releaseJobs.map((j) => j.status) };
    expect(state.sent, JSON.stringify(state)).toBe(1);
    expect(state.status, JSON.stringify(state)).toBe('published');
  });
});
