import { afterEach, describe, expect, it } from 'vitest';
import { activeHolds, listActivity, listAttention } from '@/server/core';
import { setVideoRendererOverride } from '@/server/creative';
import {
  approvePublication,
  cancelScheduledPublication,
  createPublication,
  getPublication,
  releasePublication,
  resolveUnclearPublication,
  runAccessTest,
} from '@/server/distribution';
import { uploadRequestOf } from '@/server/distribution/release';
import { getAccountRow } from '@/server/distribution/accounts';
import { setCheckoutPrice } from '@/server/evidence';
import { buildUploadPlan, scriptPublishingSimulator } from '@/server/providers/publishing';
import { useTestDb } from '../helpers/db';
import { advance, drain, notFound, recordProvider, resetProvider, setupDistribution, timeoutAfterSend, type DistributionSetup } from './helpers';

async function errorOf(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('expected a failure');
}

/** Prove an account with its private access test. */
async function prove(s: DistributionSetup, platform: 'youtube' | 'tiktok') {
  const account = s.account(platform);
  await runAccessTest(s.ctx, account.id, { renderId: s.render.id });
  await advance(s, 120_000);
  return account;
}

async function approvedDirect(s: DistributionSetup, platform: 'youtube' | 'tiktok', over: Record<string, unknown> = {}) {
  const account = s.account(platform);
  const { publication } = await createPublication(s.ctx, {
    creativeId: s.worked.id,
    connectedAccountId: account.id,
    channel: platform,
    placementCode: 'P1',
    mode: 'direct',
    title: 'Plan Thursday dinner first',
    postText: 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter',
    destinationUrl: s.destination,
    ...over,
  });
  await approvePublication(s.ctx, publication.id);
  return publication;
}

const uploadsOf = (s: DistributionSetup, id: string) => s.log.uploads.filter((u) => u.externalId === id);

describe('distribution: release, reconcile and scheduling (D3, F5, release 04)', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    resetProvider();
    setVideoRendererOverride(null);
  });

  it('F5: a timeout after Upload-Post accepted is reconciled by request id; nothing is sent twice', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    const pub = await approvedDirect(s, 'youtube');
    await scriptPublishingSimulator(s.ctx, { nextUpload: 'timeout_after_accept' });
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    let row = (await getPublication(s.ctx, pub.id))!.publication;
    expect(row.status).toBe('publishing');
    expect(row.providerResult).toMatchObject({ outcomeUnknown: true, sent: true });
    expect(row.providerRequestId).toBeNull();

    await advance(s, 3 * 60_000);
    row = (await getPublication(s.ctx, pub.id))!.publication;
    expect(row.status).toBe('published');
    expect(row.providerRequestId).toBe(pub.idempotencyKey);
    expect(row.providerResult).toMatchObject({ outcomeUnknown: false, foundBy: 'request_id' });
    expect(uploadsOf(s, pub.id)).toHaveLength(1);
    const trail = await listActivity(s.ctx, { subject: { type: 'publication', id: pub.id } });
    expect(trail.map((a) => a.action)).toEqual(expect.arrayContaining(['publication.outcome_unknown', 'publication.reconciled', 'publication.published']));
  });

  it('F5: when the request id is unknown, the external id finds the post; still one upload', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    // From now on the provider times out after storing, and status by request id answers 404.
    recordProvider((sim, log) => ({
      uploadVideo: async (req) => {
        log.uploads.push(req);
        await sim.uploadVideo(req);
        throw timeoutAfterSend();
      },
      getStatus: async () => {
        throw notFound();
      },
    }));
    const pub = await approvedDirect(s, 'youtube');
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    await advance(s, 3 * 60_000);
    const row = (await getPublication(s.ctx, pub.id))!.publication;
    expect(row.providerResult).toMatchObject({ foundBy: 'external_id' });
    expect(row.status).toBe('published');
    expect(row.providerRequestId).toBe(pub.idempotencyKey);
  });

  it('F5: not found after the lookups → unclear, held, a REVIEW item, and never re-sent', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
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
    const pub = await approvedDirect(s, 'youtube');
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    await advance(s, 20 * 60_000, 30_000);

    const detail = (await getPublication(s.ctx, pub.id))!;
    expect(detail.unclear).toBe(true);
    expect(detail.publication.status).toBe('on_hold');
    expect(detail.holds.map((h) => h.reasonCode)).toEqual(['outcome_unclear']);
    expect(detail.holds[0]!.detail.previousStatus).toBe('unclear');
    expect(detail.publication.providerResult.lookups).toBeDefined();
    const items = await listAttention(s.ctx, { status: 'open' });
    const item = items.find((i) => i.subjectId === pub.id && i.code === 'publication_unclear')!;
    expect(item).toMatchObject({ kind: 'review', title: 'Publication outcome unclear' });
    expect(log.uploads.filter((u) => u.externalId === pub.id)).toHaveLength(1);

    // A release request cannot send it again.
    expect((await errorOf(releasePublication(s.ctx, pub.id))).code).toBe('held');
    await advance(s, 60 * 60_000, 5 * 60_000);
    expect(log.uploads.filter((u) => u.externalId === pub.id)).toHaveLength(1);

    // A person decides.
    const resolved = await resolveUnclearPublication(s.ctx, pub.id, { outcome: 'not_posted' });
    expect(resolved.status).toBe('failed');
    expect(await activeHolds(s.ctx, 'publication', pub.id)).toHaveLength(0);
    expect((await listAttention(s.ctx, { status: 'open' })).some((i) => i.subjectId === pub.id && i.code === 'publication_unclear')).toBe(false);
  });

  it('a scheduled post can be cancelled until it starts; too late says so', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    const at = new Date(s.clock.now().getTime() + 60 * 60_000);
    const pub = await approvedDirect(s, 'youtube', { mode: 'scheduled', scheduledAt: at.toISOString() });
    await releasePublication(s.ctx, pub.id);
    await drain(s.ctx, s.clock);
    const scheduled = (await getPublication(s.ctx, pub.id))!.publication;
    expect(scheduled.status).toBe('scheduled');
    expect(scheduled.providerJobId).toBeTruthy();
    expect(uploadsOf(s, pub.id)[0]!.scheduledAt?.toISOString()).toBe(at.toISOString());

    const { publication: cancelled } = await cancelScheduledPublication(s.ctx, pub.id);
    expect(cancelled.status).toBe('cancelled');
    expect(s.log.cancels).toEqual([scheduled.providerJobId]);

    // Too late: within the provider's cut-off before the scheduled time.
    const soon = new Date(s.clock.now().getTime() + 10 * 60_000);
    const late = await approvedDirect(s, 'youtube', { mode: 'scheduled', scheduledAt: soon.toISOString(), placementCode: 'P2' });
    await releasePublication(s.ctx, late.id);
    await drain(s.ctx, s.clock);
    expect((await getPublication(s.ctx, late.id))!.publication.status).toBe('scheduled');
    s.clock.advance(9 * 60_000 + 30_000);
    const err = await errorOf(cancelScheduledPublication(s.ctx, late.id));
    expect(err.code).toBe('too_late');
    expect(err.message).toMatch(/Too late to cancel/);
    await advance(s, 3 * 60_000);
    expect((await getPublication(s.ctx, late.id))!.publication.status).toBe('published');
  });

  it('a change found by the recheck before release holds the post instead of publishing it (E4)', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    const pub = await approvedDirect(s, 'youtube');
    await releasePublication(s.ctx, pub.id);
    // The checkout now says $15 while the approved offer says $12.
    await setCheckoutPrice(s.ctx, s.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    await drain(s.ctx, s.clock);
    await advance(s, 2 * 60_000);
    const detail = (await getPublication(s.ctx, pub.id))!;
    expect(detail.publication.status).toBe('on_hold');
    expect(detail.holds.length).toBeGreaterThan(0);
    expect(uploadsOf(s, pub.id)).toHaveLength(0);
  });

  it('sends the disclosure flags each platform needs (D4)', async () => {
    const s = await setupDistribution();
    await prove(s, 'youtube');
    await prove(s, 'tiktok');
    const yt = await approvedDirect(s, 'youtube');
    const tt = await approvedDirect(s, 'tiktok');
    await releasePublication(s.ctx, yt.id);
    await releasePublication(s.ctx, tt.id);
    await drain(s.ctx, s.clock);
    const fieldsOf = (id: string) => buildUploadPlan(uploadsOf(s, id)[0]!).fields;
    expect(fieldsOf(yt.id)).toEqual(expect.arrayContaining([['is_ai_generated', 'true'], ['containsSyntheticMedia', 'true'], ['selfDeclaredMadeForKids', 'false']]));
    expect(fieldsOf(tt.id)).toEqual(expect.arrayContaining([['is_ai_generated', 'true'], ['is_aigc', 'true'], ['brand_organic_toggle', 'true'], ['post_mode', 'DIRECT_POST']]));
    expect(fieldsOf(tt.id).some(([n]) => n === 'privacy_level' )).toBe(false);

    // The TikTok access test went out as "only me" with the disclosure on.
    const tiktokTest = s.log.uploads.find((u) => u.accessTest && u.platforms[0] === 'tiktok')!;
    expect(buildUploadPlan(tiktokTest).fields).toEqual(expect.arrayContaining([['privacy_level', 'SELF_ONLY'], ['is_aigc', 'true'], ['brand_organic_toggle', 'true']]));

    // Instagram: the same publication shape carries the AI label (no private test exists there).
    const ig = (await getAccountRow(s.ctx, s.account('instagram').id))!;
    const igPlan = buildUploadPlan(uploadRequestOf({ ...(await getPublication(s.ctx, yt.id))!.publication, channel: 'instagram' }, ig, { bytes: new Uint8Array([1]), filename: 'v.mp4', mime: 'video/mp4' }, 'UTC'));
    expect(igPlan.fields).toEqual(expect.arrayContaining([['is_ai_generated', 'true'], ['instagram_description', 'What needs to happen before Thursday dinner? Ad for Monday Map • AI presenter']]));
  });
});
