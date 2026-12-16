import { afterEach, describe, expect, it } from 'vitest';
import { getValidApproval, holdDependents, listAttention } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import {
  approvePublication,
  createPublication,
  editPublication,
  getPublication,
  handleUploadPostWebhook,
  listAccounts,
  releasePublication,
  runAccessTest,
} from '@/server/distribution';
import { createPublishingSimulator, signUploadPostPayload } from '@/server/providers/publishing';
import { useTestDb } from '../helpers/db';
import { advance, drain, resetProvider, setupDistribution, type DistributionSetup } from './helpers';

const SECRET = 'whsec_fix_secret';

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

async function proveYouTube(s: DistributionSetup) {
  await runAccessTest(s.ctx, s.account('youtube').id, { renderId: s.render.id });
  await advance(s, 120_000);
}

async function scheduled(s: DistributionSetup, at: Date) {
  const { publication } = await createPublication(s.ctx, {
    creativeId: s.worked.id,
    connectedAccountId: s.account('youtube').id,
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

describe('distribution: review fixes', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('DIST-1: a hold placed after the handover cancels the Upload-Post job before the post time, without anyone pressing cancel', async () => {
    const s = await setupDistribution();
    await proveYouTube(s);
    const at = new Date(s.clock.now().getTime() + 60 * 60_000);
    const pub = await scheduled(s, at);
    const render = (await getPublication(s.ctx, pub.id))!.render!;
    await holdDependents(s.ctx, { type: 'asset', id: render.videoAssetId! }, { reasonCode: 'rights_revoked', reason: 'Audio rights withdrawn' });

    await advance(s, 60 * 60_000 + 5 * 60_000, 60_000);
    expect(s.log.cancels).toHaveLength(1);
    const after = (await getPublication(s.ctx, pub.id))!.publication;
    expect(after.status).toBe('cancelled');
    const atProvider = await createPublishingSimulator(s.ctx).getStatus({ requestId: pub.idempotencyKey });
    expect(atProvider.overall).toBe('cancelled');
    const items = await listAttention(s.ctx);
    expect(items.some((i) => i.dedupeKey === `publication_stopped:${pub.id}`)).toBe(true);
  });

  it('DIST-1: a scheduled post that nothing stops is left alone by the guard and goes live', async () => {
    const s = await setupDistribution();
    await proveYouTube(s);
    const at = new Date(s.clock.now().getTime() + 30 * 60_000);
    const pub = await scheduled(s, at);
    await advance(s, 30 * 60_000 + 5 * 60_000, 60_000);
    expect(s.log.cancels).toHaveLength(0);
    expect((await getPublication(s.ctx, pub.id))!.publication.status).toBe('published');
  });

  it('DIST-1: a post held too late to stop is recorded as live (not left "on hold") and flagged for a person', async () => {
    const s = await setupDistribution();
    await proveYouTube(s);
    const at = new Date(s.clock.now().getTime() + 30 * 60_000);
    const pub = await scheduled(s, at);
    // Past the guard (10 min before) and inside Upload-Post's last minute: nothing can stop it now.
    await advance(s, 30 * 60_000 - 30_000, 60_000);
    const render = (await getPublication(s.ctx, pub.id))!.render!;
    await holdDependents(s.ctx, { type: 'asset', id: render.videoAssetId! }, { reasonCode: 'rights_revoked', reason: 'Audio rights withdrawn' });
    expect((await getPublication(s.ctx, pub.id))!.publication.status).toBe('on_hold');
    await advance(s, 5 * 60_000, 30_000);
    expect((await getPublication(s.ctx, pub.id))!.publication.status).toBe('published');
    const items = await listAttention(s.ctx);
    expect(items.some((i) => i.dedupeKey === `publication_live_while_held:${pub.id}`)).toBe(true);
  });

  it('DIST-2: account events change only the account with the same platform id, and never revive a revoked one', async () => {
    const s = await setupDistribution();
    await proveYouTube(s);
    const yt = (await listAccounts(s.ctx)).find((a) => a.platform === 'youtube')!;
    expect(yt.platformAccountId).toBeTruthy();

    const reauth = signed({ event: 'social_account_reauth_required', platform: 'youtube', profile_username: 'mondaymap', account_name: yt.platformAccountId }, s.clock.now(), 'dlv_fix_1');
    expect((await handleUploadPostWebhook(reauth.raw, reauth.headers, { now: s.clock.now(), secret: SECRET })).status).toBe('updated');
    expect((await listAccounts(s.ctx)).find((a) => a.id === yt.id)!.status).toBe('needs_reauth');

    // No account id: the profile name alone selects nothing.
    const vague = signed({ event: 'social_account_disconnected', platform: 'youtube', profile_username: 'mondaymap' }, s.clock.now(), 'dlv_fix_2');
    expect((await handleUploadPostWebhook(vague.raw, vague.headers, { now: s.clock.now(), secret: SECRET })).status).toBe('unmatched');

    const gone = signed({ event: 'social_account_disconnected', platform: 'youtube', profile_username: 'mondaymap', account_name: yt.platformAccountId }, s.clock.now(), 'dlv_fix_3');
    await handleUploadPostWebhook(gone.raw, gone.headers, { now: s.clock.now(), secret: SECRET });
    const revoked = (await listAccounts(s.ctx)).find((a) => a.id === yt.id)!;
    expect(revoked.status).toBe('revoked');
    expect(revoked.directPublish).toBeNull();

    const back = signed({ event: 'social_account_connected', platform: 'youtube', profile_username: 'mondaymap', account_name: yt.platformAccountId }, s.clock.now(), 'dlv_fix_4');
    expect((await handleUploadPostWebhook(back.raw, back.headers, { now: s.clock.now(), secret: SECRET })).status).toBe('unchanged');
    expect((await listAccounts(s.ctx)).find((a) => a.id === yt.id)!.status).toBe('revoked');
  });

  it('DIST-3: the "only me" TikTok test still proves direct posting', async () => {
    const s = await setupDistribution();
    const tt = s.account('tiktok');
    await runAccessTest(s.ctx, tt.id, { renderId: s.render.id });
    await advance(s, 120_000);
    expect((await listAccounts(s.ctx)).find((a) => a.id === tt.id)!.directPublish).not.toBeNull();
  });

  it('DIST-6: an approval racing an edit never leaves the publication "approved" for a hash nobody approved', async () => {
    const s = await setupDistribution();
    for (const placement of ['P1', 'P2', 'P3']) {
      const { publication } = await createPublication(s.ctx, {
        creativeId: s.worked.id,
        connectedAccountId: null,
        channel: 'tiktok',
        placementCode: placement,
        mode: 'export',
        title: 'Plan dinner',
        postText: 'Ad for Monday Map • AI presenter',
        destinationUrl: s.destination,
      });
      await Promise.allSettled([
        approvePublication(s.ctx, publication.id),
        editPublication(s.ctx, publication.id, { postText: `Edited ${placement}. Ad for Monday Map • AI presenter` }),
      ]);
      const row = (await getPublication(s.ctx, publication.id))!.publication;
      if (row.status === 'approved') {
        expect(await getValidApproval(s.ctx, 'publication', row.id, row.contentHash)).toBeTruthy();
      } else {
        expect(row.status).toBe('awaiting_approval');
      }
    }
  });
});
