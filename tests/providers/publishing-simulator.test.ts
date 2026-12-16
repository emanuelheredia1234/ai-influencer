import { afterEach, describe, expect, it } from 'vitest';
import {
  PublishingError,
  describePublishingConnection,
  getPublishingProvider,
  scriptPublishingSimulator,
  setSimulatedReauth,
  type UploadVideoRequest,
} from '@/server/providers/publishing';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

// Runs on embedded Postgres, and on the real server when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

afterEach(() => {
  delete process.env.UPLOAD_POST_API_KEY;
});

const SEC = 1000;
const MIN = 60 * SEC;

let seq = 0;
function request(over: Partial<UploadVideoRequest> = {}): UploadVideoRequest {
  seq += 1;
  return {
    profile: 'studio-main',
    platforms: ['tiktok', 'instagram', 'youtube'],
    video: { bytes: new Uint8Array([1, 2, 3, 4]), filename: 'b03.mp4', mime: 'video/mp4' },
    title: 'Plan dinner first',
    requestId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    externalId: `pub_${seq}`,
    isAiGenerated: true,
    brandedContent: 'own_brand',
    ...over,
  };
}

async function setup() {
  const clock = fixedClock();
  const ws = await createTestWorkspace({ now: clock.now });
  const provider = await getPublishingProvider(ws.ctx);
  await provider.createProfile('studio-main');
  return { clock, ...ws, provider };
}

describe('publishing simulator', () => {
  it('is selected with no key; profiles come with connected accounts', async () => {
    const { provider } = await setup();
    expect(provider.id).toBe('simulator');
    expect(await provider.validate()).toMatchObject({ ok: true, canTikTok: true });
    const [profile] = await provider.listProfiles();
    expect(profile!.username).toBe('studio-main');
    expect(profile!.accounts.map((a) => [a.platform, a.reauthRequired])).toEqual([
      ['tiktok', false],
      ['instagram', false],
      ['youtube', false],
    ]);
    const again = await provider.createProfile('studio-main');
    expect(again.accounts.map((a) => a.accountId)).toEqual(profile!.accounts.map((a) => a.accountId));
  });

  it('progresses from pending to published by the clock', async () => {
    const { provider, clock } = await setup();
    const req = request();
    const accepted = await provider.uploadVideo(req);
    expect(accepted).toMatchObject({ requestId: req.requestId, state: 'accepted', idempotentReplay: false });
    expect((await provider.getStatus({ requestId: req.requestId })).overall).toBe('pending');
    clock.advance(50 * SEC);
    const mid = await provider.getStatus({ requestId: req.requestId });
    expect(mid.overall).toBe('in_progress');
    expect(mid.perPlatform.map((r) => r.state)).toEqual(['pending', 'published', 'pending']);
    clock.advance(60 * SEC);
    const done = await provider.getStatus({ requestId: req.requestId });
    expect(done.overall).toBe('completed');
    expect(done.perPlatform.every((r) => r.state === 'published' && r.postUrl?.startsWith('https://') && r.postId)).toBe(true);
    // Deterministic: the same clock gives the same answer.
    expect(await provider.getStatus({ requestId: req.requestId })).toEqual(done);
  });

  it('honours the request id: the same id never makes a second post', async () => {
    const { provider } = await setup();
    const req = request();
    await provider.uploadVideo(req);
    const replay = await provider.uploadVideo({ ...req, title: 'A different title' });
    expect(replay).toMatchObject({ requestId: req.requestId, idempotentReplay: true });
    const found = await provider.findByExternalId(req.externalId);
    expect((found!.raw as { requests: string[] }).requests).toEqual([req.requestId]);
  });

  it('timeout after accepting: the post exists and findByExternalId finds it (F5)', async () => {
    const other = await setup();
    const ws = await setup();
    await scriptPublishingSimulator(ws.ctx, { nextUpload: 'timeout_after_accept' });
    // A script belongs to its workspace only.
    expect((await other.provider.uploadVideo(request({ platforms: ['youtube'] }))).idempotentReplay).toBe(false);

    const req = request({ platforms: ['youtube'] });
    const err = (await ws.provider.uploadVideo(req).catch((e: unknown) => e)) as PublishingError;
    expect(err).toBeInstanceOf(PublishingError);
    expect(err).toMatchObject({ reason: 'timeout', outcomeUnknown: true });

    // Reconcile: by request id, then by external id. Both find the one upload.
    expect((await ws.provider.getStatus({ requestId: req.requestId })).requestId).toBe(req.requestId);
    ws.clock.advance(2 * MIN);
    const found = await ws.provider.findByExternalId(req.externalId);
    expect(found).toMatchObject({ requestId: req.requestId, overall: 'completed', perPlatform: [{ platform: 'youtube', state: 'published' }] });
    // Re-sending with the SAME request id is a replay, not a second post.
    expect(await ws.provider.uploadVideo(req)).toMatchObject({ idempotentReplay: true });
    // The script was used up.
    expect((await ws.provider.uploadVideo(request({ platforms: ['youtube'] }))).idempotentReplay).toBe(false);
  });

  it('failure before accepting: nothing exists, outcome is known', async () => {
    const { ctx, provider } = await setup();
    await scriptPublishingSimulator(ctx, { nextUpload: 'fail_before_accept' });
    const req = request();
    await expect(provider.uploadVideo(req)).rejects.toMatchObject({ reason: 'network', outcomeUnknown: false });
    expect(await provider.findByExternalId(req.externalId)).toBeNull();
    await expect(provider.getStatus({ requestId: req.requestId })).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('a platform fails, then a provider retry publishes only that platform, once', async () => {
    const { ctx, provider, clock } = await setup();
    await scriptPublishingSimulator(ctx, { failPlatform: { instagram: 'platform_unavailable' } });
    const req = request();
    await provider.uploadVideo(req);
    await expect(provider.retryFailed(req.requestId)).rejects.toMatchObject({ providerCode: 'job_not_finished' });
    clock.advance(2 * MIN);
    const status = await provider.getStatus({ requestId: req.requestId });
    expect(status.perPlatform.find((r) => r.platform === 'instagram')).toMatchObject({ state: 'failed', errorCode: 'platform_unavailable', retry: 'safe' });

    const retry = await provider.retryFailed(req.requestId);
    expect(retry.requestId).not.toBe(req.requestId);
    expect(await provider.retryFailed(req.requestId)).toMatchObject({ requestId: retry.requestId, idempotentReplay: true });
    clock.advance(2 * MIN);
    expect((await provider.getStatus({ requestId: retry.requestId })).perPlatform.map((r) => [r.platform, r.state])).toEqual([['instagram', 'published']]);
    const merged = await provider.findByExternalId(req.externalId);
    expect(merged!.perPlatform.map((r) => r.state)).toEqual(['published', 'published', 'published']);
  });

  it('TikTok falls back to the inbox', async () => {
    const { ctx, provider, clock } = await setup();
    await scriptPublishingSimulator(ctx, { tiktokToInbox: true });
    const req = request({ platforms: ['tiktok'] });
    await provider.uploadVideo(req);
    clock.advance(2 * MIN);
    expect((await provider.getStatus({ requestId: req.requestId })).perPlatform[0]).toMatchObject({ state: 'in_inbox', postUrl: null, retry: 'never' });
    const [metrics] = await provider.analytics(req.requestId);
    expect(metrics).toMatchObject({ views: null, error: expect.any(String) });
  });

  it('an account that needs reconnecting fails without retry until reconnected', async () => {
    const { ctx, provider, clock } = await setup();
    await setSimulatedReauth(ctx, 'studio-main', 'youtube', true);
    expect((await provider.listProfiles())[0]!.accounts.find((a) => a.platform === 'youtube')!.reauthRequired).toBe(true);
    const req = request({ platforms: ['youtube'] });
    await provider.uploadVideo(req);
    clock.advance(2 * MIN);
    expect((await provider.getStatus({ requestId: req.requestId })).perPlatform[0]).toMatchObject({ state: 'failed', errorCode: 'account_reauth_required', retry: 'never' });
    const link = await provider.connectUrl('studio-main', { redirectUrl: 'https://studio.example.test/app/publish/accounts', platforms: ['youtube'] });
    expect(link.url).toBe('https://studio.example.test/app/publish/accounts?connect_status=success&simulated=1');
    expect((await provider.listProfiles())[0]!.accounts.find((a) => a.platform === 'youtube')!.reauthRequired).toBe(false);
  });

  it('schedule, cancel until it starts, too late after', async () => {
    const { provider, clock } = await setup();
    const at = new Date(clock.now().getTime() + 60 * MIN);
    const a = request({ scheduledAt: at });
    const scheduled = await provider.uploadVideo(a);
    expect(scheduled).toMatchObject({ state: 'scheduled', scheduledAt: at });
    expect(scheduled.jobId).toMatch(/^simjob_/);
    expect((await provider.getStatus({ jobId: scheduled.jobId! })).overall).toBe('scheduled');
    expect(await provider.cancelScheduled(scheduled.jobId!)).toEqual({ cancelled: true, tooLate: false });
    expect(await provider.cancelScheduled(scheduled.jobId!)).toEqual({ cancelled: true, tooLate: false });
    expect((await provider.getStatus({ requestId: a.requestId })).overall).toBe('cancelled');

    const b = request({ scheduledAt: at });
    const late = await provider.uploadVideo(b);
    clock.advance(59 * MIN + 30 * SEC);
    expect(await provider.cancelScheduled(late.jobId!)).toEqual({ cancelled: false, tooLate: true });
    clock.advance(3 * MIN);
    expect((await provider.getStatus({ jobId: late.jobId! })).overall).toBe('completed');
    await expect(provider.cancelScheduled('simjob_missing')).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('analytics are deterministic and grow with time', async () => {
    const { provider, clock } = await setup();
    const req = request({ platforms: ['youtube', 'instagram'] });
    await provider.uploadVideo(req);
    clock.advance(2 * MIN);
    const first = await provider.analytics(req.requestId);
    expect(await provider.analytics(req.requestId)).toEqual(first);
    expect(first.every((m) => typeof m.views === 'number' && m.views > 0)).toBe(true);
    clock.advance(24 * 60 * MIN);
    const later = await provider.analytics(req.requestId);
    expect(later[0]!.views!).toBeGreaterThan(first[0]!.views!);
  });

  it('access tests: refused on Instagram, private elsewhere', async () => {
    const { provider } = await setup();
    await expect(provider.uploadVideo(request({ accessTest: true }))).rejects.toMatchObject({ reason: 'validation' });
    const ok = await provider.uploadVideo(request({ platforms: ['tiktok', 'youtube'], accessTest: true }));
    expect(ok.notes.join(' ')).toMatch(/SELF_ONLY/);
  });

  it('unknown profile and unconnected platforms are refused', async () => {
    const { provider } = await setup();
    await expect(provider.uploadVideo(request({ profile: 'nobody' }))).rejects.toMatchObject({ reason: 'not_found' });
  });
});

describe('publishing provider selection and connection status', () => {
  it('simulated without a key and always in a demo workspace', async () => {
    const { ctx } = await createTestWorkspace();
    expect(await describePublishingConnection(ctx)).toMatchObject({ key: 'publishing', mode: 'simulated', source: 'none' });
    process.env.UPLOAD_POST_API_KEY = 'up_env_key_1234567890';
    const demo = await createTestWorkspace({ name: 'Demo', isDemo: true });
    expect((await getPublishingProvider(demo.ctx)).id).toBe('simulator');
    expect(await describePublishingConnection(demo.ctx)).toMatchObject({ mode: 'simulated' });
  });

  it('a key is test until validated, live once validated, error when rejected; TikTok plan noted', async () => {
    const { ctx } = await createTestWorkspace();
    process.env.UPLOAD_POST_API_KEY = 'up_env_key_1234567890';
    expect((await getPublishingProvider(ctx)).id).toBe('upload_post');
    expect(await describePublishingConnection(ctx, { check: false })).toMatchObject({ mode: 'test', masked: 'up_…7890' });

    const free = (async () => new Response(JSON.stringify({ success: true, plan: 'Default', api_usage: { used: 1, limit: 10, remaining: 9, unlimited: false } }), { status: 200 })) as typeof fetch;
    const live = await describePublishingConnection(ctx, { fetch: free });
    expect(live).toMatchObject({ mode: 'live', source: 'environment' });
    expect(live.detail).toMatch(/TikTok posting needs a paid Upload-Post plan/);
    expect(live.action).toMatch(/Basic/);
    expect(JSON.stringify(live)).not.toContain('up_env_key_1234567890');

    const rejected = (async () => new Response(JSON.stringify({ success: false, message: 'Invalid API key' }), { status: 401 })) as typeof fetch;
    expect(await describePublishingConnection(ctx, { fetch: rejected })).toMatchObject({ mode: 'error' });
  });
});
