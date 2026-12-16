import { describe, expect, it } from 'vitest';
import {
  getPublishingProvider,
  normalizeStatusBody,
  signUploadPostPayload,
  verifyUploadPostWebhook,
  type UploadVideoRequest,
} from '@/server/providers/publishing';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

attachTestDb({ postgres: true });

const NOW = new Date('2026-12-01T17:00:00.000Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const SECRET = 'whsec_review_upload_post';

describe('review: Upload-Post normalisation', () => {
  it('a platform row still "processing" under a terminal "failed" status is not reported as pending with retry "never"', () => {
    // Research §4.1: top-level "failed" = no activity for > 1 h or a platform never reported within 1 h.
    const status = normalizeStatusBody(
      {
        request_id: 'req_1',
        status: 'failed',
        results: [
          { platform: 'youtube', success: true, status: 'completed', post_url: 'https://youtube.com/shorts/x', platform_post_id: 'x' },
          { platform: 'tiktok', status: 'processing' },
        ],
      },
      { requestId: 'req_1' },
    );
    expect(status.overall).toBe('completed');
    const tiktok = status.perPlatform.find((r) => r.platform === 'tiktok')!;
    // The provider stopped: this row will never progress. It must not look like work in flight
    // that needs no follow-up; the post may or may not exist.
    expect(tiktok.state === 'pending' && tiktok.retry === 'never').toBe(false);
  });
});

describe('review: Upload-Post webhook signature', () => {
  it('rejects a signature header with extra characters after the digest', () => {
    const raw = JSON.stringify({ event: 'upload_completed', request_id: 'req_1', platform: 'youtube', result: { success: true } });
    const good = signUploadPostPayload(raw, SECRET, NOW_S);
    const headers = { 'x-upload-post-timestamp': String(NOW_S), 'x-upload-post-signature': `${good}zz-not-hex` };
    expect(() => verifyUploadPostWebhook(raw, headers, SECRET, NOW)).toThrow();
  });
});

let seq = 0;
function request(over: Partial<UploadVideoRequest> = {}): UploadVideoRequest {
  seq += 1;
  return {
    profile: 'studio-main',
    platforms: ['tiktok', 'instagram', 'youtube'],
    video: { bytes: new Uint8Array([1, 2, 3, 4]), filename: 'b03.mp4', mime: 'video/mp4' },
    title: 'Plan dinner first',
    requestId: `00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`,
    externalId: `pub_review_${seq}`,
    isAiGenerated: true,
    brandedContent: 'own_brand',
    ...over,
  };
}

describe('review: simulator under concurrency', () => {
  it('never creates two uploads for one request id when calls race', async () => {
    const clock = fixedClock();
    const ws = await createTestWorkspace({ now: clock.now });
    const provider = await getPublishingProvider(ws.ctx);
    await provider.createProfile('studio-main');
    const req = request();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, async () => (await getPublishingProvider(ws.ctx)).uploadVideo(req)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<{ requestId: string; idempotentReplay: boolean }>).value);
    expect(ok.length).toBeGreaterThan(0);
    expect(new Set(ok.map((r) => r.requestId))).toEqual(new Set([req.requestId]));
    expect(ok.filter((r) => !r.idempotentReplay).length).toBeLessThanOrEqual(1);
    clock.advance(10 * 60_000);
    const found = await provider.findByExternalId(req.externalId);
    expect(found!.perPlatform.map((r) => r.platform).sort()).toEqual(['instagram', 'tiktok', 'youtube']);
    expect((found!.raw as { requests: string[] }).requests).toEqual([req.requestId]);
  });

  it('a scripted timeout-after-accept is not lost when the same request races', async () => {
    const clock = fixedClock();
    const ws = await createTestWorkspace({ now: clock.now });
    const provider = await getPublishingProvider(ws.ctx);
    await provider.createProfile('studio-main');
    const { scriptPublishingSimulator } = await import('@/server/providers/publishing');
    await scriptPublishingSimulator(ws.ctx, { nextUpload: 'timeout_after_accept' });
    const req = request();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => provider.uploadVideo(req)));
    const timeouts = results.filter((r) => r.status === 'rejected' && (r.reason as { reason?: string }).reason === 'timeout');
    expect(timeouts.length).toBe(1);
  });
});
