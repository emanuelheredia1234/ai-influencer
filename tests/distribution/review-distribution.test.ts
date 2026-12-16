import { afterEach, describe, expect, it } from 'vitest';
import { activeHolds, holdDependents, pauseWorkspace } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import {
  approvePublication,
  cancelScheduledPublication,
  createPublication,
  getPublication,
  handleUploadPostWebhook,
  resolveUnclearPublication,
  listAccounts,
  releasePublication,
  runAccessTest,
} from '@/server/distribution';
import { createPublishingSimulator, signUploadPostPayload } from '@/server/providers/publishing';
import { useTestDb } from '../helpers/db';
import { advance, drain, notFound, recordProvider, resetProvider, setupDistribution, timeoutAfterSend, type DistributionSetup } from './helpers';

const SECRET = 'whsec_review_secret';

function signed(body: unknown, now: Date, delivery: string) {
  const raw = JSON.stringify(body);
  const ts = Math.floor(now.getTime() / 1000);
  return {
    raw,
    headers: {
      'x-upload-post-signature': signUploadPostPayload(raw, SECRET, ts),
      'x-upload-post-timestamp': String(ts),
      'x-upload-post-delivery': delivery,
      'content-type': 'application/json',
    } as Record<string, string>,
  };
}

async function prove(s: DistributionSetup, platform: 'youtube' | 'tiktok', mode?: 'private' | 'draft') {
  const account = s.account(platform);
  await runAccessTest(s.ctx, account.id, { renderId: s.render.id, ...(mode ? { mode } : {}) });
  await advance(s, 120_000);
  return account;
}

async function scheduledOnYouTube(s: DistributionSetup, at: Date) {
  const account = s.account('youtube');
  const { publication } = await createPublication(s.ctx, {
    creativeId: s.worked.id,
    connectedAccountId: account.id,
    channel: 'youtube',
    placementCode: 'P1',
    mode: 'scheduled',
    scheduledAt: at.toISOString(),
    title: 'Plan Thursday dinner first',
    postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
    destinationUrl: s.destination,
  });
  await approvePublication(s.ctx, publication.id);
  await releasePublication(s.ctx, publication.id);
  await drain(s.ctx, s.clock);
  return publication;
}

describe('review: distribution', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('E4/release 04: a material change holding a post already scheduled at Upload-Post stops it from going live, and it can still be cancelled', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    const at = new Date(s.clock.now().getTime() + 2 * 60 * 60_000);
    const pub = await scheduledOnYouTube(s, at);
    expect((await getPublication(s.ctx, pub.id))!.publication.status).toBe('scheduled');

    // A material change to something the post depends on (here: the video asset, e.g. rights
    // withdrawn) holds the dependent post for review (E4, Q4).
    const render = (await getPublication(s.ctx, pub.id))!.render!;
    const heldSubjects = await holdDependents(s.ctx, { type: 'asset', id: render.videoAssetId! }, { reasonCode: 'rights_revoked', reason: 'Audio rights withdrawn' });
    expect(heldSubjects.map((h) => h.subjectId)).toContain(pub.id);
    const held = (await getPublication(s.ctx, pub.id))!;
    expect(held.holds.length).toBeGreaterThan(0);
    expect(held.publication.status).toBe('on_hold');

    // Either the hold cancelled the Upload-Post job, or the owner can still cancel it.
    let cancelError: unknown = null;
    if (s.log.cancels.length === 0) {
      await cancelScheduledPublication(s.ctx, pub.id).catch((e) => (cancelError = e));
    }
    expect(cancelError).toBeNull();
    expect(s.log.cancels.length).toBe(1);

    // After the scheduled time the held post must not be live.
    s.clock.advance(2 * 60 * 60_000 + 60_000);
    await advance(s, 5 * 60_000);
    const after = (await getPublication(s.ctx, pub.id))!.publication;
    expect(after.status).not.toBe('published');
    const atProvider = await createPublishingSimulator(s.ctx).getStatus({ requestId: pub.idempotencyKey });
    expect(atProvider.perPlatform.find((r) => r.platform === 'youtube')?.state).not.toBe('published');
  });

  it('W3: pausing the workspace does not let an already scheduled post go out', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    const at = new Date(s.clock.now().getTime() + 60 * 60_000);
    const pub = await scheduledOnYouTube(s, at);
    expect((await getPublication(s.ctx, pub.id))!.publication.status).toBe('scheduled');
    await pauseWorkspace(s.ctx, 'Owner paused marketing');
    // The worker keeps running while time passes (one-minute steps). The original single
    // 61-minute jump with no worker run in between could only pass if pauseWorkspace itself
    // reached Upload-Post, which core offers no hook for; essential jobs still run while paused.
    await advance(s, 60 * 60_000 + 6 * 60_000, 60_000);
    // The studio refreshes its view of the post; it must not have been published while paused.
    const row = (await getPublication(s.ctx, pub.id))!.publication;
    expect(row.status).not.toBe('published');
    const atProvider = await createPublishingSimulator(s.ctx).getStatus({ requestId: pub.idempotencyKey });
    expect(atProvider.perPlatform.find((r) => r.platform === 'youtube')?.state).not.toBe('published');
    expect(s.log.cancels.length + (row.status === 'cancelled' ? 1 : 0)).toBeGreaterThan(0);
  });

  it('D1: a TikTok inbox-draft access test does not prove direct posting', async () => {
    const s = await setupDistribution();
    const tt = await prove(s, 'tiktok', 'draft');
    const sent = s.log.uploads.find((u) => u.accessTest && u.platforms[0] === 'tiktok')!;
    expect(sent.perPlatform?.tiktok?.accessTestMode).toBe('draft');
    const row = (await listAccounts(s.ctx)).find((a) => a.id === tt.id)!;
    // The draft went to the inbox; Direct Post (the action later used) was never exercised.
    expect(row.directPublish).toBeNull();
  });

  it('webhook: an account event from one Upload-Post account does not rewrite another workspace\'s account', async () => {
    const a = await setupDistribution({ name: 'Studio A' });
    const b = await setupDistribution({ name: 'Studio B' });
    const ytB = await prove(b, 'youtube');
    const before = (await listAccounts(b.ctx)).find((x) => x.id === ytB.id)!;
    expect(before.directPublish).not.toBeNull();

    // Studio A (its own Upload-Post account, same profile name) reconnects a different channel.
    const ev = signed(
      { event: 'social_account_connected', platform: 'youtube', profile_username: 'mondaymap', account_name: 'UC_other_channel_of_A', status: 'connected' },
      a.clock.now(),
      'dlv_cross_1',
    );
    await handleUploadPostWebhook(ev.raw, ev.headers, { now: a.clock.now(), secret: SECRET });

    const after = (await listAccounts(b.ctx)).find((x) => x.id === ytB.id)!;
    expect(after.platformAccountId).toBe(before.platformAccountId);
    expect(after.directPublish).not.toBeNull();
  });

  it('concurrency: two identical publications prepared at once → one, the other refused', async () => {
    const s = await setupDistribution();
    const input = {
      creativeId: s.worked.id,
      connectedAccountId: null,
      channel: 'tiktok' as const,
      placementCode: 'P1',
      mode: 'export' as const,
      title: 'Plan dinner',
      postText: 'Ad for Monday Map • AI presenter',
      destinationUrl: s.destination,
    };
    const results = await Promise.allSettled([createPublication(s.ctx, input), createPublication(s.ctx, input)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await activeHolds(s.ctx, 'publication', 'none')).toHaveLength(0);
  });

  async function unclearYouTube(s: DistributionSetup, found: { value: boolean }) {
    await prove(s, 'youtube');
    const log = recordProvider((sim) => ({
      uploadVideo: async (req) => {
        log.uploads.push(req);
        await sim.uploadVideo(req); // the post really exists at the provider
        throw timeoutAfterSend();
      },
      getStatus: async (q) => {
        if (!found.value) throw notFound();
        return sim.getStatus(q);
      },
      findByExternalId: async (id) => (found.value ? sim.findByExternalId(id) : null),
    }));
    const { publication } = await createPublication(s.ctx, {
      creativeId: s.worked.id,
      connectedAccountId: s.account('youtube').id,
      channel: 'youtube',
      placementCode: 'P1',
      mode: 'direct',
      title: 'Plan Thursday dinner first',
      postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
      destinationUrl: s.destination,
    });
    await approvePublication(s.ctx, publication.id);
    await releasePublication(s.ctx, publication.id);
    await drain(s.ctx, s.clock);
    await advance(s, 20 * 60_000, 30_000);
    expect((await getPublication(s.ctx, publication.id))!.unclear).toBe(true);
    return { publication, log };
  }

  it('F5: a person\'s "not posted" decision on an unclear post cannot later be flipped to verified', async () => {
    const s = await setupDistribution();
    const { publication } = await unclearYouTube(s, { value: false });
    const failed = await resolveUnclearPublication(s.ctx, publication.id, { outcome: 'not_posted' });
    expect(failed.status).toBe('failed');
    await expect(resolveUnclearPublication(s.ctx, publication.id, { outcome: 'posted', postUrl: 'https://youtube.com/shorts/x' })).rejects.toBeTruthy();
    expect((await getPublication(s.ctx, publication.id))!.publication.status).toBe('failed');
  });

  it('F5: an unclear post that Upload-Post later reports (webhook) is followed, not left held as unclear', async () => {
    const s = await setupDistribution();
    const found = { value: false };
    const { publication } = await unclearYouTube(s, found);
    found.value = true;
    const ev = signed({ event: 'upload_completed', request_id: publication.idempotencyKey, external_id: publication.id, platform: 'youtube', result: { success: true } }, s.clock.now(), 'dlv_late_1');
    expect((await handleUploadPostWebhook(ev.raw, ev.headers, { now: s.clock.now(), secret: SECRET })).status).toBe('queued');
    await advance(s, 2 * 60_000);
    const detail = (await getPublication(s.ctx, publication.id))!;
    expect(detail.publication.status).toBe('published');
  });
});
