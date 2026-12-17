/**
 * Higgsfield adapter against a local fake server (presenter-video design §7.2, §14): uploads,
 * exact bodies, idempotent submits (a replay returns the same request; a changed body is 422),
 * timeouts resent safely with the same key, 429 queue full with Retry-After, every status
 * including `canceled`, cancel and delete, /estimate quotes and their failure, Soul ID training
 * reconciled by name, and downloads.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BlockedError } from '@/lib/errors';
import {
  HIGGSFIELD_DEFAULT_STYLE_ID,
  PresenterVideoError,
  createHiggsfieldPresenterProvider,
  parseWav,
  readHiggsfieldUsage,
  preparedFromStored,
  pseudonymousUser,
  storedRequest,
  type ClipSpec,
  type GenerationOp,
  type HiggsfieldConfig,
  type PresenterVideoProvider,
} from '@/server/providers/presenter-video';
import { ALLOWED, identityFixture, mediaInput, png, sendBytes, sendJson, sleep, startFakeServer, voiceWav, type FakeRequest, type FakeServer, type IdentityFixture } from './fake-server';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
const HOSTS = ['api.higgsfield.ai', 'cdn.higgsfield.ai', 'storage.higgsfield.test', 'evil.example'];
const WEBHOOK = 'https://studio.example/api/webhooks/presenter-video/higgsfield/rt_abc123';
const MP4 = new Uint8Array(readFileSync(path.join(process.cwd(), 'assets/media/simulated-clip.mp4')));
const ctl = { user: pseudonymousUser('ws_test'), allowedNames: ALLOWED, webhookUrl: WEBHOOK };

let server: FakeServer;
let fx: IdentityFixture;
/** Uploaded bytes by public URL. */
const stored = new Map<string, Buffer>();

beforeAll(async () => {
  server = await startFakeServer();
  fx = await identityFixture('higgsfield');
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => {
  server.reset();
  stored.clear();
  uploadRoutes();
});

function uploadRoutes(): void {
  let n = 0;
  server.on('POST', '/files/generate-upload-url', (req, res) => {
    n++;
    const type = (req.json as { content_type: string }).content_type;
    const ext = type === 'audio/wav' ? 'wav' : 'png';
    sendJson(res, 200, {
      public_url: `https://cdn.higgsfield.ai/input/${n}.${ext}`,
      upload_url: `https://storage.higgsfield.test/put/${n}`,
      content_type: type,
      upload_headers: { 'Content-Type': type, 'x-amz-tagging': 'retention=temporary' },
    });
  });
  server.on('PUT', /^\/put\/\d+$/, (req, res) => {
    const id = req.path.split('/').pop();
    stored.set(`https://cdn.higgsfield.ai/input/${id}.${String(req.headers['content-type']).includes('wav') ? 'wav' : 'png'}`, req.body);
    res.writeHead(200);
    res.end();
  });
}

function provider(over: Partial<HiggsfieldConfig> = {}): PresenterVideoProvider {
  return createHiggsfieldPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, fetch: server.mappedFetch(HOSTS), timeoutMs: 2_000, ...over });
}

function clip(over: Partial<ClipSpec> = {}): ClipSpec {
  return {
    sceneId: 'cta',
    line: 'Preview Monday Map and see the full $12 planner.',
    speech: 'lip_sync',
    framing: 'medium',
    camera: 'slow_push_in',
    action: 'gestures_down',
    durationMs: 3_200,
    voiceLine: mediaInput('ast_vl', voiceWav(1_400), 'audio/wav'),
    ...over,
  };
}

function clipOp(over: Partial<ClipSpec> = {}): GenerationOp {
  return { type: 'clip', identity: fx.identity, clip: clip(over), inputs: { keyframe: (over.framing ?? 'medium') === 'medium' ? fx.medium : fx.closeUp, references: [fx.front, fx.side] } };
}

/** A fake Higgsfield that honours Idempotency-Key the documented way. */
function idempotentGeneration(path: string, opts: { delayFirstMs?: number } = {}) {
  const byKey = new Map<string, { hash: string; id: string }>();
  let created = 0;
  server.on('POST', path, async (req: FakeRequest, res) => {
    const key = String(req.headers['idempotency-key'] ?? '');
    const hash = createHash('sha256').update(`${req.query.toString()}|${req.body.toString('utf8')}|${req.headers['hf-expires-after']}`).digest('hex');
    const known = byKey.get(key);
    if (known && known.hash !== hash) return sendJson(res, 422, { detail: 'Idempotency-Key was already used with different request parameters' });
    if (!known) {
      created++;
      byKey.set(key, { hash, id: `9417a243-e457-4075-895b-b68f3cda53${String(created).padStart(2, '0')}` });
      if (created === 1 && opts.delayFirstMs) await sleep(opts.delayFirstMs);
    }
    const id = byKey.get(key)!.id;
    sendJson(res, 200, { status: 'queued', request_id: id, status_url: `https://api.higgsfield.ai/requests/${id}/status`, cancel_url: `https://api.higgsfield.ai/requests/${id}/cancel`, expires_after: 604800 }, { 'x-correlation-id': 'corr-1' });
  });
  return { created: () => created };
}

describe('Higgsfield talking clip (Wan 2.6, driven by our WAV)', () => {
  it('uploads the keyframe and the padded voice line, then builds the exact body', async () => {
    const prepared = await provider().prepare(clipOp(), ctl);
    expect(prepared.path).toBe('/wan/v2.6/image-to-video');
    expect(prepared.query).toEqual({ hf_webhook: WEBHOOK });
    expect(prepared.body).toEqual({
      image_url: 'https://cdn.higgsfield.ai/input/1.png',
      audio_url: 'https://cdn.higgsfield.ai/input/2.wav',
      prompt: 'The presenter from the image speaks to the camera with natural lip movement matching the audio, small head movement, the camera pushes in very slowly. No text, logos or products.',
      negative_prompt: 'text, subtitles, watermark, logo, extra people, distorted face',
      duration: 5,
      resolution: '720p',
      seed: 271_828,
      prompt_extend: false,
      multi_shots: false,
    });
    expect(prepared.meter).toEqual({ unit: 'second', quantity: 5, model: 'wan/v2.6/image-to-video', variant: '720p' });
    // Uploads: the request for an address carries the key, the PUT never does.
    const asks = server.requests.filter((r) => r.path === '/files/generate-upload-url');
    expect(asks.map((r) => (r.json as { content_type: string }).content_type)).toEqual(['image/png', 'audio/wav']);
    expect(asks[0]!.headers.authorization).toBe(`Key ${KEY}`);
    const puts = server.requests.filter((r) => r.method === 'PUT');
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(put.headers.authorization).toBeUndefined();
      expect(put.headers['x-amz-tagging']).toBe('retention=temporary');
    }
    expect(Buffer.compare(stored.get('https://cdn.higgsfield.ai/input/1.png')!, Buffer.from(fx.medium.bytes))).toBe(0);
    // Wan wants 3–30 s of audio: the 1.4 s line was padded with silence to 3 s.
    expect(parseWav(new Uint8Array(stored.get('https://cdn.higgsfield.ai/input/2.wav')!)).durationMs).toBe(3_000);
  });

  it('the stored request is the wire request: it can be sent again byte for byte', async () => {
    const prepared = await provider().prepare(clipOp(), ctl);
    expect(prepared.resendable).toBe(true);
    const again = preparedFromStored(JSON.parse(JSON.stringify(storedRequest(prepared))));
    expect(again.body).toEqual(prepared.body);
    expect(again.requestHash).toBe(prepared.requestHash);
  });

  it('a talking shot needs the voice line (no xAI key means silent shots instead)', async () => {
    await expect(provider().prepare(clipOp({ voiceLine: undefined }), ctl)).rejects.toThrow(/silent/);
    expect(server.requests).toHaveLength(0);
  });

  it('a silent shot uses Kling 3.0 Pro with sound off and a motion-only prompt', async () => {
    const prepared = await provider().prepare(clipOp({ speech: 'silent', framing: 'close_up', durationMs: 2_000, voiceLine: undefined }), ctl);
    expect(prepared.path).toBe('/kling-video/v3.0/pro/image-to-video');
    expect(prepared.body).toMatchObject({ image_url: 'https://cdn.higgsfield.ai/input/1.png', duration: 3, sound: 'off', multi_shots: false });
    expect(prepared.body.prompt).toContain('The presenter does not speak.');
    expect(prepared.meter.variant).toBe('sound_off');
  });

  it('refuses an http webhook and guards the spoken line even though only its audio is sent', async () => {
    await expect(provider().prepare(clipOp(), { ...ctl, webhookUrl: 'http://studio.example/hook' })).rejects.toThrow(/https/);
    const error = await provider().prepare(clipOp({ line: "I'm a certified nutritionist and I use this daily." }), ctl).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BlockedError);
    expect(['invented_credentials', 'personal_experience']).toContain((error as BlockedError).code);
    expect(server.requests).toHaveLength(0);
  });
});

describe('Higgsfield submit', () => {
  it('sends the key, the idempotency key, Hf-Expires-After and the webhook; a replay returns the same request', async () => {
    const fake = idempotentGeneration('/wan/v2.6/image-to-video');
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    const first = await p.submit(prepared, { idempotencyKey: 'ais.0a1b2c3d.clip.0123456789ab.1' });
    expect(first).toMatchObject({ kind: 'accepted', providerRequestId: '9417a243-e457-4075-895b-b68f3cda5301', meta: { status: 'queued', correlationId: 'corr-1' } });
    const req = server.requests.find((r) => r.path === '/wan/v2.6/image-to-video')!;
    expect(req.headers.authorization).toBe(`Key ${KEY}`);
    expect(req.headers['idempotency-key']).toBe('ais.0a1b2c3d.clip.0123456789ab.1');
    expect(req.headers['hf-expires-after']).toBe('86400');
    expect(req.query.get('hf_webhook')).toBe(WEBHOOK);
    expect(req.json).toEqual(prepared.body);

    const replay = await p.submit(preparedFromStored(storedRequest(prepared)), { idempotencyKey: 'ais.0a1b2c3d.clip.0123456789ab.1' });
    expect(replay).toMatchObject({ kind: 'accepted', providerRequestId: '9417a243-e457-4075-895b-b68f3cda5301' });
    expect(fake.created()).toBe(1);
  });

  it('the same key with a changed body (422) is an unknown outcome, never resent and never answered with a new key', async () => {
    idempotentGeneration('/wan/v2.6/image-to-video');
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    await p.submit(prepared, { idempotencyKey: 'ais.k.clip.1' });
    const changed = await p.prepare(clipOp({ camera: 'static' }), ctl);
    const out = await p.submit(changed, { idempotencyKey: 'ais.k.clip.1' });
    // The key was consumed by an accepted request (a rejected one does not consume it): it may be running and billed.
    expect(out).toMatchObject({ kind: 'unknown', resendSafe: false, code: 'idempotency_mismatch' });
  });

  it('a timeout is unknown but safe to resend with the same key: the provider made one request', async () => {
    const fake = idempotentGeneration('/wan/v2.6/image-to-video', { delayFirstMs: 700 });
    const p = provider({ submitTimeoutMs: 200 });
    const prepared = await p.prepare(clipOp(), ctl);
    const lost = await p.submit(prepared, { idempotencyKey: 'ais.k.clip.2' });
    expect(lost).toMatchObject({ kind: 'unknown', resendSafe: true });
    await sleep(800);
    const resent = await p.submit(preparedFromStored(storedRequest(prepared)), { idempotencyKey: 'ais.k.clip.2' });
    expect(resent).toMatchObject({ kind: 'accepted', providerRequestId: '9417a243-e457-4075-895b-b68f3cda5301' });
    expect(fake.created()).toBe(1);
  });

  it('429 account_queue_full honours Retry-After; 423 and 503 are retryable; 403 and 401 are final; 500 is unknown', async () => {
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    const answer = async (status: number, body: unknown, headers: Record<string, string> = {}) => {
      server.reset();
      server.on('POST', '/wan/v2.6/image-to-video', (_req, res) => sendJson(res, status, body, headers));
      return p.submit(prepared, { idempotencyKey: 'ais.k.clip.3' });
    };
    expect(await answer(429, { detail: { code: 'account_queue_full', message: 'Too many queued generations for this account', retryable: true, limit: 40, retry_after_seconds: 30 } }, { 'retry-after': '30' })).toMatchObject({
      kind: 'rejected',
      retryable: true,
      retryAfterMs: 30_000,
      code: 'account_queue_full',
    });
    expect(await answer(429, { detail: { code: 'account_queue_full', retry_after_seconds: 12 } })).toMatchObject({ retryAfterMs: 12_000 });
    expect(await answer(423, { detail: 'Model is temporarily blocked' })).toMatchObject({ kind: 'rejected', retryable: true, code: 'model_blocked' });
    expect(await answer(503, { code: 'admission_control_unavailable', retryable: true })).toMatchObject({ kind: 'rejected', retryable: true, code: 'admission_control_unavailable' });
    expect(await answer(403, { code: 'api_key_expired', detail: 'This API key has expired.' })).toMatchObject({ kind: 'rejected', retryable: false, code: 'api_key_expired' });
    expect(await answer(403, { detail: 'Insufficient balance' })).toMatchObject({ kind: 'rejected', retryable: false, code: 'insufficient_balance' });
    expect(await answer(401, { detail: 'Invalid credentials' })).toMatchObject({ kind: 'rejected', retryable: false, code: 'auth' });
    expect(await answer(400, { detail: [{ msg: 'duration must be 5, 10 or 15' }] })).toMatchObject({ kind: 'rejected', retryable: false, code: 'invalid_request', message: expect.stringContaining('duration must be 5, 10 or 15') });
    expect(await answer(500, { detail: 'oops' })).toMatchObject({ kind: 'unknown', resendSafe: true });
  });
});

describe('Higgsfield status', () => {
  const RID = '9417a243-e457-4075-895b-b68f3cda5303';

  async function statusOf(body: unknown, op: GenerationOp['type'] = 'clip') {
    server.reset();
    server.on('GET', `/requests/${RID}/status`, (_req, res) => sendJson(res, 200, body, { 'x-correlation-id': 'corr-9' }));
    return provider().poll({ providerRequestId: RID, op });
  }

  it('queued and in_progress are pending; completed carries the output and its expiry', async () => {
    expect(await statusOf({ status: 'queued', request_id: RID })).toEqual({ kind: 'pending', providerStatus: 'queued' });
    expect(await statusOf({ status: 'in_progress', request_id: RID })).toEqual({ kind: 'pending', providerStatus: 'in_progress' });
    const done = await statusOf({ status: 'completed', request_id: RID, expires_at: '2026-12-23T12:00:00Z', video: { url: 'https://cdn.higgsfield.ai/out/v.mp4' } });
    expect(done).toMatchObject({ kind: 'succeeded', outputs: [{ url: 'https://cdn.higgsfield.ai/out/v.mp4', mime: 'video/mp4' }], meta: { correlationId: 'corr-9' } });
    expect(done.kind === 'succeeded' && done.expiresAt?.toISOString()).toBe('2026-12-23T12:00:00.000Z');
    expect(done.kind === 'succeeded' && done.billedMicroUsd).toBeUndefined();
    const images = await statusOf({ status: 'completed', request_id: RID, images: [{ url: 'https://cdn.higgsfield.ai/out/1.jpg' }, { url: 'http://cdn.higgsfield.ai/insecure.jpg' }] }, 'portrait_set');
    expect(images).toMatchObject({ kind: 'succeeded', outputs: [{ url: 'https://cdn.higgsfield.ai/out/1.jpg' }] });
  });

  it('failed and nsfw are not charged; canceled is terminal', async () => {
    expect(await statusOf({ status: 'failed', request_id: RID, error: 'Generation failed' })).toMatchObject({ kind: 'failed', charged: 'no', message: 'Higgsfield: Generation failed' });
    expect(await statusOf({ status: 'nsfw', request_id: RID, error: null })).toMatchObject({ kind: 'moderated', charged: 'no' });
    expect(await statusOf({ status: 'canceled', request_id: RID })).toEqual({ kind: 'cancelled' });
    expect(await statusOf({ status: 'completed', request_id: RID })).toMatchObject({ kind: 'failed', code: 'no_output' });
  });

  it('cancel: 202 while queued, 400 once started; delete: 200, and 409 while running', async () => {
    const p = provider();
    server.on('POST', `/requests/${RID}/cancel`, (_req, res) => {
      res.writeHead(202);
      res.end();
    });
    expect(await p.cancel({ providerRequestId: RID, op: 'clip' })).toBe('cancelled');
    server.reset();
    server.on('POST', `/requests/${RID}/cancel`, (_req, res) => sendJson(res, 400, { detail: 'Request already started' }));
    expect(await p.cancel({ providerRequestId: RID, op: 'clip' })).toBe('too_late');
    server.on('DELETE', `/requests/${RID}`, (_req, res) => sendJson(res, 200, { request_id: RID, status: 'deleted' }));
    await expect(p.forget!({ providerRequestId: RID, op: 'clip' })).resolves.toBeUndefined();
    server.reset();
    server.on('DELETE', `/requests/${RID}`, (_req, res) => sendJson(res, 409, { detail: 'Request is still running' }));
    await expect(p.forget!({ providerRequestId: RID, op: 'clip' })).rejects.toMatchObject({ code: 'still_running', retryable: true });
  });

  it('downloads outputs from Higgsfield hosts only', async () => {
    server.on('GET', '/out/v.mp4', (_req, res) => sendBytes(res, MP4, 'video/mp4'));
    const file = await provider().download({ url: 'https://cdn.higgsfield.ai/out/v.mp4', mime: 'video/mp4' }, { op: 'clip' });
    expect(file.kind).toBe('mp4');
    await expect(provider().download({ url: 'https://evil.example/v.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
  });
});

describe('Higgsfield quotes', () => {
  it('uses /estimate with the exact prepared body', async () => {
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    server.on('POST', '/estimate/wan/v2.6/image-to-video', (_req, res) => sendJson(res, 200, { usd: '0.376' }));
    const q = await p.quote(clipOp(), { prepared });
    expect(q).toMatchObject({ microUsd: 376_000, usd: '0.376', reserveMicroUsd: 376_000, estimateMaxMinor: 38, source: 'provider_estimate' });
    const ask = server.requests.find((r) => r.path === '/estimate/wan/v2.6/image-to-video')!;
    expect(ask.json).toEqual(prepared.body);
    expect(ask.query.get('hf_webhook')).toBeNull();
  });

  it('an estimate failure is a missing quote (B6): nothing may be reserved', async () => {
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    server.on('POST', '/estimate/wan/v2.6/image-to-video', (_req, res) => sendJson(res, 500, { detail: 'boom' }));
    await expect(p.quote(clipOp(), { prepared })).rejects.toMatchObject({ code: 'missing_quote' });
    server.reset();
    server.on('POST', '/estimate/wan/v2.6/image-to-video', (_req, res) => sendJson(res, 200, { usd: 'about a dollar' }));
    await expect(p.quote(clipOp(), { prepared })).rejects.toBeInstanceOf(BlockedError);
    const closed = await startFakeServer();
    const origin = closed.origin;
    await closed.close();
    await expect(createHiggsfieldPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, baseUrl: origin }).quote(clipOp(), { prepared })).rejects.toMatchObject({ code: 'missing_quote' });
  });

  it('without the uploaded inputs a media step is quoted at the published rate; Soul ID training always is', async () => {
    const q = await provider().quote(clipOp());
    expect(q).toMatchObject({ microUsd: 376_000, source: 'published_rate' });
    const training = await provider().quote({ type: 'identity_training', name: 'ais-pv_1-1', images: [fx.front] });
    expect(training).toMatchObject({ microUsd: 2_500_000, estimateMaxMinor: 250, source: 'published_rate' });
    expect(server.requests).toHaveLength(0);
  });
});

describe('Higgsfield identity steps', () => {
  it('a character sheet never sends an identity photo and is always an adult', async () => {
    const p = provider();
    const op: GenerationOp = { type: 'identity_sheet', brief: 'Invented, fictional adult presenter for short product videos. Appearance: adult woman, dark bob.', selection: { gender: ['female'], hair: ['bob'] }, seed: 42_817 };
    const prepared = await p.prepare(op, ctl);
    expect(prepared.path).toBe('/higgsfield/ai-influencer');
    expect(prepared.body).toEqual({ tier: 'normal', selection: { gender: ['female'], hair: ['bob'], age: ['adult'] }, brief: op.brief, image_url: null, item_image_urls: [], seed: 42_817, variation_index: 0, trait_variants: null });
    await expect(p.prepare({ ...op, selection: { age: ['mature'] } } as GenerationOp, ctl)).rejects.toThrow(/always an adult/);
    server.on('POST', '/estimate/higgsfield/ai-influencer', (_req, res) => sendJson(res, 200, { usd: 0.05 }));
    expect(await p.quote(op)).toMatchObject({ microUsd: 50_000, estimateMaxMinor: 5, source: 'provider_estimate' });
  });

  it('Soul 2 portraits and keyframes send every field explicitly', async () => {
    const p = provider();
    const set = await p.prepare({ type: 'portrait_set', prompt: 'Photorealistic vertical 9:16 portrait photo of the same fictional adult presenter.', source: fx.front, seed: 1234, batch: 4 }, ctl);
    expect(set.body).toEqual({ image_url: 'https://cdn.higgsfield.ai/input/1.png', prompt: 'Photorealistic vertical 9:16 portrait photo of the same fictional adult presenter.', aspect_ratio: '9:16', resolution: '1080p', enhance_prompt: false, seed: 1234, batch_size: 4, style_id: HIGGSFIELD_DEFAULT_STYLE_ID });
    const soul = { customReferenceId: '3f9a1c2e-0000-4000-8000-000000000001', styleId: HIGGSFIELD_DEFAULT_STYLE_ID, strength: 1 };
    const kf = await p.prepare({ type: 'reference_view', prompt: 'Photorealistic vertical 9:16 photo of the same fictional adult presenter.', sources: [fx.front], seed: 271_828, soul }, ctl);
    expect(kf.path).toBe('/higgsfield-ai/soul/v2/standard');
    expect(kf.body).toMatchObject({ custom_reference_id: soul.customReferenceId, custom_reference_strength: 1, batch_size: 1, enhance_prompt: false, seed: 271_828, style_id: HIGGSFIELD_DEFAULT_STYLE_ID });
    expect(kf.body.image_url).toBeUndefined();
  });

  it('Soul ID training: uploads, legacy and key headers, no expiry header; an unknown outcome is reconciled by name, not resent', async () => {
    const p = provider({ submitTimeoutMs: 200 });
    const op: GenerationOp = { type: 'identity_training', name: 'ais-pv_123-1', images: [fx.front, fx.side, mediaInput('ast_extra', await png(7))] };
    const prepared = await p.prepare(op, ctl);
    expect(prepared.query).toEqual({});
    expect(prepared.body).toEqual({
      name: 'ais-pv_123-1',
      model_version: 'v2',
      input_images: [1, 2, 3].map((n) => ({ type: 'image_url', image_url: `https://cdn.higgsfield.ai/input/${n}.png` })),
    });
    server.on('POST', '/v1/custom-references', async (_req, res) => {
      await sleep(600);
      sendJson(res, 200, { id: '3f9a1c2e-0000-4000-8000-0000000000aa', name: 'ais-pv_123-1', status: 'queued' });
    });
    const lost = await p.submit(prepared, { idempotencyKey: 'ais.k.train.1' });
    expect(lost).toMatchObject({ kind: 'unknown', resendSafe: false });
    const sent = server.requests.find((r) => r.path === '/v1/custom-references')!;
    expect(sent.headers.authorization).toBe(`Key ${KEY}`);
    expect(sent.headers['hf-api-key']).toBe('0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f');
    expect(sent.headers['hf-secret']).toBe('hf_secret_value_123');
    expect(sent.headers['hf-expires-after']).toBeUndefined();

    server.on('GET', '/v1/custom-references/list', (req, res) =>
      sendJson(res, 200, {
        total: 2,
        page: Number(req.query.get('page')),
        page_size: 50,
        total_pages: 1,
        items: [
          { id: '3f9a1c2e-0000-4000-8000-0000000000bb', name: 'someone else', status: 'completed' },
          { id: '3f9a1c2e-0000-4000-8000-0000000000aa', name: 'ais-pv_123-1', status: 'in_progress' },
        ],
      }),
    );
    expect(await p.reconcile!(prepared)).toMatchObject({ kind: 'accepted', providerRequestId: '3f9a1c2e-0000-4000-8000-0000000000aa', meta: { reconciled: true } });
    expect(await p.reconcile!({ ...prepared, record: { ...prepared.record, name: 'never-sent' } })).toBeNull();
    expect(server.requests.filter((r) => r.path === '/v1/custom-references')).toHaveLength(1);
  });

  it('Soul ID status: in progress, then completed with the reference id; failed is reported', async () => {
    const id = '3f9a1c2e-0000-4000-8000-0000000000aa';
    server.on('GET', `/v1/custom-references/${id}`, (_req, res) => sendJson(res, 200, { id, status: 'in_progress' }));
    expect(await provider().poll({ providerRequestId: id, op: 'identity_training' })).toEqual({ kind: 'pending', providerStatus: 'in_progress' });
    server.reset();
    server.on('GET', `/v1/custom-references/${id}`, (_req, res) => sendJson(res, 200, { id, status: 'completed', reference_media: [{ id: 'm1', media_url: 'https://cdn.higgsfield.ai/r/1.jpg' }] }));
    expect(await provider().poll({ providerRequestId: id, op: 'identity_training' })).toMatchObject({ kind: 'succeeded', outputs: [], meta: { customReferenceId: id } });
    server.reset();
    server.on('GET', `/v1/custom-references/${id}`, (_req, res) => sendJson(res, 200, { id, status: 'failed', fail_reason: 'Not enough faces' }));
    expect(await provider().poll({ providerRequestId: id, op: 'identity_training' })).toMatchObject({ kind: 'failed', code: 'training_failed', message: expect.stringContaining('Not enough faces') });
    expect(await provider().cancel({ providerRequestId: id, op: 'identity_training' })).toBe('unsupported');
  });
});

describe('Higgsfield usage analytics (reconciliation only)', () => {
  it('sums the estimated cost per model over the pages, in micro-USD', async () => {
    server.on('GET', '/models/usage', (req, res) => {
      const page = Number(req.query.get('page'));
      expect(req.headers.authorization).toBe(`Key ${KEY}`);
      expect(req.query.get('timeframe')).toBe('day');
      const rows =
        page === 1
          ? [{ bucket: '2026-12-15T00:00:00Z', results: [{ model: 'wan/v2.6/image-to-video', unit: 'second', quantity: '10', unit_price: '0.0752', cost: '0.7520', currency: 'USD' }] }]
          : [{ bucket: '2026-12-16T00:00:00Z', results: [{ model: 'higgsfield/ai-influencer', cost: '0.1000', currency: 'USD' }, { model: 'wan/v2.6/image-to-video', cost: '0.3760', currency: 'USD' }, { model: 'x', cost: '9', currency: 'EUR' }] }];
      sendJson(res, 200, { time_series: rows, total: 2, page, limit: 1 });
    });
    const usage = await readHiggsfieldUsage({ apiKey: KEY, fetch: server.mappedFetch(HOSTS) }, { start: new Date('2026-12-09T00:00:00Z'), end: NOW });
    expect(usage).toEqual({ totalMicroUsd: 1_228_000, byModel: { 'wan/v2.6/image-to-video': 1_128_000, 'higgsfield/ai-influencer': 100_000 }, complete: true });
    await expect(readHiggsfieldUsage({ apiKey: KEY }, { start: new Date('2026-10-01T00:00:00Z'), end: NOW })).rejects.toThrow(/31 days/);
  });
});

describe('Higgsfield configuration', () => {
  it('needs KEY_ID:KEY_SECRET', () => {
    expect(() => createHiggsfieldPresenterProvider({ apiKey: 'only-a-secret', now: () => NOW, cost: { currency: 'USD' } })).toThrow(PresenterVideoError);
    expect(() => createHiggsfieldPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, expiresAfterSeconds: 60 })).toThrow(/3600/);
  });
});
