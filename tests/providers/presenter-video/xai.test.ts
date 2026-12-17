/**
 * xAI adapter against a local fake server (presenter-video design §7.1, §14): request shapes,
 * accepted / rejected / unknown classification, polling of every status, billed cost, 429 with
 * Retry-After, a POST timeout that is never resent, downloads, and speech.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BlockedError } from '@/lib/errors';
import {
  PresenterVideoError,
  buildWav,
  createXaiPresenterProvider,
  createXaiVoiceProvider,
  preparedFromStored,
  pseudonymousUser,
  storedRequest,
  type ClipSpec,
  type GenerationOp,
  type PresenterVideoProvider,
  type XaiConfig,
} from '@/server/providers/presenter-video';
import { ALLOWED, identityFixture, mediaInput, png, sendBytes, sendJson, sleep, startFakeServer, type FakeServer, type IdentityFixture } from './fake-server';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const KEY = 'xai-test-key-0000000000';
const USER = pseudonymousUser('ws_test');
const HOSTS = ['api.x.ai', 'vidgen.x.ai', 'imgen.x.ai', 'evil.example'];
const MP4 = new Uint8Array(readFileSync(path.join(process.cwd(), 'assets/media/simulated-clip.mp4')));

let server: FakeServer;
let fx: IdentityFixture;

beforeAll(async () => {
  server = await startFakeServer();
  fx = await identityFixture('xai');
});
afterAll(async () => {
  await server.close();
});
beforeEach(() => server.reset());

function provider(over: Partial<XaiConfig> = {}): PresenterVideoProvider {
  return createXaiPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, fetch: server.mappedFetch(HOSTS), prices: undefined, reserveMargin: 0.25, timeoutMs: 2_000, ...over });
}

function clip(over: Partial<ClipSpec> = {}): ClipSpec {
  return { sceneId: 'hook', line: 'What needs to happen before Thursday dinner?', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera', durationMs: 3_200, ...over };
}

function clipOp(over: Partial<ClipSpec> = {}): GenerationOp {
  return { type: 'clip', identity: fx.identity, clip: clip(over), inputs: { keyframe: over.framing === 'medium' ? fx.medium : fx.closeUp, references: [fx.front, fx.side] } };
}

const ctl = { user: USER, allowedNames: ALLOWED };
const KEY_1 = 'ais.0a1b2c3d.clip.0123456789ab.1';

describe('xAI clip request', () => {
  it('sends the exact reference-to-video body: pinned keyframe, references, preset voice, 9:16 720p', async () => {
    server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, 200, { request_id: 'vid-001' }));
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    const out = await p.submit(prepared, { idempotencyKey: KEY_1 });
    expect(out).toEqual({ kind: 'accepted', providerRequestId: 'vid-001', meta: {} });

    expect(server.requests).toHaveLength(1);
    const req = server.requests[0]!;
    expect(req.host).toBe('api.x.ai');
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.headers['idempotency-key']).toBeUndefined();
    const body = req.json as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'grok-imagine-video-1.5-2026-05-30', duration: 4, aspect_ratio: '9:16', resolution: '720p', user: USER, reference_audios: [{ voice_id: 'eve' }] });
    expect((body.image as { url: string }).url).toBe(`data:image/png;base64,${Buffer.from(fx.closeUp.bytes).toString('base64')}`);
    expect((body.reference_images as { url: string }[]).map((r) => r.url.slice(0, 22))).toEqual(['data:image/png;base64,', 'data:image/png;base64,']);
    const prompt = body.prompt as string;
    expect(prompt).toContain('<IMAGE_0> is the opening frame. The presenter is the same adult person as in <IMAGE_1> and <IMAGE_2>');
    expect(prompt).toContain('with the voice of <AUDIO_0>, calmly and clearly: "What needs to happen before Thursday dinner?"');
    expect(prompt).toContain('No on-screen text, no captions, no logos, no products, no screens, no other people, no music.');
  });

  it('stores the request without inline media and never rebuilds it for a resend', async () => {
    const prepared = await provider().prepare(clipOp(), ctl);
    expect(JSON.stringify(prepared.record)).not.toContain('base64');
    expect(prepared.record.image).toEqual({ url: { assetId: fx.closeUp.assetId, sha256: fx.closeUp.sha256 } });
    expect(prepared.resendable).toBe(false);
    const stored = storedRequest(prepared);
    expect(stored.requestHash).toBe(prepared.requestHash);
    expect(() => preparedFromStored(stored)).toThrow(/never sent again/);
    // A hand-made request carrying the stored stand-ins is refused before anything is sent.
    await expect(provider().submit({ ...prepared, body: prepared.record }, { idempotencyKey: KEY_1 })).rejects.toThrow(/cannot be sent/);
    expect(server.requests).toHaveLength(0);
  });

  it('a silent shot has no voice reference and says the presenter does not speak', async () => {
    const prepared = await provider().prepare(clipOp({ speech: 'silent', framing: 'medium', durationMs: 2_000 }), ctl);
    expect(prepared.body.reference_audios).toBeUndefined();
    expect(prepared.body.duration).toBe(2);
    expect(prepared.prompt).toContain('The presenter does not speak.');
  });

  it('refuses inputs that are not the approved ones, a look from another provider, and a talking shot without a voice', async () => {
    const p = provider();
    const wrongKeyframe = { ...clipOp(), inputs: { keyframe: fx.medium, references: [fx.front, fx.side] } } as GenerationOp;
    await expect(p.prepare(wrongKeyframe, ctl)).rejects.toThrow(/not the approved one/);
    const swapped = { ...clipOp(), inputs: { keyframe: fx.closeUp, references: [fx.side, fx.front] } } as GenerationOp;
    await expect(p.prepare(swapped, ctl)).rejects.toThrow(/approved order/);
    const tampered = { ...clipOp(), inputs: { keyframe: { ...fx.closeUp, bytes: await png(99) }, references: [fx.front, fx.side] } } as GenerationOp;
    await expect(p.prepare(tampered, ctl)).rejects.toThrow(/checksum/);
    const higgs = await identityFixture('higgsfield');
    await expect(p.prepare({ ...clipOp(), identity: higgs.identity } as GenerationOp, ctl)).rejects.toThrow(/another provider/);
    const oldTemplate = { ...clipOp(), identity: { ...fx.identity, promptTemplate: { version: 'presenter-prompts.v0', sha256: '0'.repeat(64) } } } as GenerationOp;
    await expect(p.prepare(oldTemplate, ctl)).rejects.toMatchObject({ code: 'presenter_template_changed' });
    const mute = { ...clipOp(), identity: { ...fx.identity, voice: { kind: 'none' as const } } } as GenerationOp;
    await expect(p.prepare(mute, ctl)).rejects.toThrow(/no xAI voice/);
    await expect(p.prepare(clipOp(), { ...ctl, user: 'owner@example.com' })).rejects.toThrow(/pseudonymous/);
  });

  it('guards the assembled prompt: a real person in the look is refused before anything is sent', async () => {
    const op = { ...clipOp(), identity: { ...fx.identity, appearance: 'adult woman who looks like Taylor Swift' } } as GenerationOp;
    const error = await provider().prepare(op, ctl).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BlockedError);
    expect((error as BlockedError).code).toBe('real_person_reference');
    const line = clipOp({ line: 'I use this every Sunday.' });
    await expect(provider().prepare(line, ctl)).rejects.toMatchObject({ code: 'personal_experience' });
    expect(server.requests).toHaveLength(0);
  });

  it('refuses steps that belong to Higgsfield', async () => {
    const error = await provider().prepare({ type: 'identity_sheet', brief: 'Invented adult presenter.', selection: {}, seed: 7 }, ctl).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresenterVideoError);
    expect((error as PresenterVideoError).code).toBe('unsupported_op');
  });
});

describe('xAI submit outcomes', () => {
  it('429 with retry-after is a retryable rejection: nothing was created', async () => {
    server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, 429, { code: 'slow_down', error: 'Too many requests' }, { 'retry-after': '7' }));
    const p = provider();
    const out = await p.submit(await p.prepare(clipOp(), ctl), { idempotencyKey: KEY_1 });
    expect(out).toMatchObject({ kind: 'rejected', retryable: true, retryAfterMs: 7_000, code: 'slow_down', httpStatus: 429 });
  });

  it('4xx before a request id is a final rejection with the provider text shortened and cleaned', async () => {
    server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, 400, { code: 'invalid_argument', error: 'Unknown voice "evee".\u0007 Valid voices: eve, ara' }));
    const p = provider();
    const out = await p.submit(await p.prepare(clipOp(), ctl), { idempotencyKey: KEY_1 });
    expect(out).toMatchObject({ kind: 'rejected', retryable: false, code: 'invalid_request', httpStatus: 400 });
    expect(out.kind === 'rejected' && out.message).toBe('xAI refused the request: Unknown voice "evee". Valid voices: eve, ara');
    for (const [status, code] of [[401, 'auth'], [403, 'permission_denied'], [404, 'not_found'], [422, 'invalid_request']] as const) {
      server.reset();
      server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, status, { error: 'no' }));
      expect(await p.submit(await p.prepare(clipOp(), ctl), { idempotencyKey: KEY_1 })).toMatchObject({ kind: 'rejected', retryable: false, code });
    }
  });

  it('a POST timeout is unknown and is never resent', async () => {
    server.on('POST', '/v1/videos/generations', async (_req, res) => {
      await sleep(600);
      sendJson(res, 200, { request_id: 'late' });
    });
    const p = provider({ submitTimeoutMs: 150 });
    const out = await p.submit(await p.prepare(clipOp(), ctl), { idempotencyKey: KEY_1 });
    expect(out).toMatchObject({ kind: 'unknown', resendSafe: false });
    await sleep(700);
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('a 5xx after sending, or an unreadable 2xx, is unknown; a refused connection proves nothing was sent', async () => {
    const p = provider();
    const prepared = await p.prepare(clipOp(), ctl);
    server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, 502, { error: 'bad gateway' }));
    expect(await p.submit(prepared, { idempotencyKey: KEY_1 })).toMatchObject({ kind: 'unknown', resendSafe: false });
    server.reset();
    server.on('POST', '/v1/videos/generations', (_req, res) => sendJson(res, 200, { id: 'not-the-field' }));
    expect(await p.submit(prepared, { idempotencyKey: KEY_1 })).toMatchObject({ kind: 'unknown', resendSafe: false });

    const closed = await startFakeServer();
    const origin = closed.origin;
    await closed.close();
    const offline = createXaiPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, baseUrl: origin });
    expect(await offline.submit(prepared, { idempotencyKey: KEY_1 })).toMatchObject({ kind: 'rejected', retryable: true, code: 'network_not_sent' });
  });
});

describe('xAI polling', () => {
  it('pending → done: the video, its billed cost and the model', async () => {
    let calls = 0;
    server.on('GET', '/v1/videos/vid-001', (_req, res) => {
      calls++;
      if (calls === 1) return sendJson(res, 200, { status: 'pending', progress: 40 });
      return sendJson(res, 200, {
        status: 'done',
        model: 'grok-imagine-video-1.5-2026-05-30',
        progress: 100,
        video: { url: 'https://vidgen.x.ai/xai-vidgen-bucket/xai-video-vid-001.mp4', duration: 4, respect_moderation: true },
        usage: { cost_in_usd_ticks: 3_200_000_000 },
      });
    });
    const p = provider();
    expect(await p.poll({ providerRequestId: 'vid-001', op: 'clip' })).toEqual({ kind: 'pending', progress: 40, providerStatus: 'pending' });
    const done = await p.poll({ providerRequestId: 'vid-001', op: 'clip' });
    expect(done).toMatchObject({ kind: 'succeeded', billedMicroUsd: 320_000, model: 'grok-imagine-video-1.5-2026-05-30', outputs: [{ url: 'https://vidgen.x.ai/xai-vidgen-bucket/xai-video-vid-001.mp4', mime: 'video/mp4' }] });
  });

  it('respect_moderation false is moderated, with the bill when xAI reports one', async () => {
    server.on('GET', '/v1/videos/vid-2', (_req, res) => sendJson(res, 200, { status: 'done', video: { url: '', duration: 4, respect_moderation: false }, usage: { cost_in_usd_ticks: 3_200_000_000 } }));
    server.on('GET', '/v1/videos/vid-3', (_req, res) => sendJson(res, 200, { status: 'done', video: { url: null, respect_moderation: false } }));
    const p = provider();
    expect(await p.poll({ providerRequestId: 'vid-2', op: 'clip' })).toMatchObject({ kind: 'moderated', billedMicroUsd: 320_000, charged: 'yes' });
    expect(await p.poll({ providerRequestId: 'vid-3', op: 'clip' })).toMatchObject({ kind: 'moderated', charged: 'unknown' });
  });

  it('failed with each documented error code; a moderation block is reported as moderated', async () => {
    const p = provider();
    for (const code of ['invalid_argument', 'permission_denied', 'failed_precondition', 'service_unavailable', 'internal_error']) {
      server.reset();
      server.on('GET', '/v1/videos/vid-f', (_req, res) => sendJson(res, 200, { status: 'failed', error: { code, message: `it failed (${code})` } }));
      expect(await p.poll({ providerRequestId: 'vid-f', op: 'clip' })).toMatchObject({ kind: 'failed', code, charged: 'unknown' });
    }
    server.reset();
    server.on('GET', '/v1/videos/vid-m', (_req, res) => sendJson(res, 200, { status: 'failed', error: { code: 'invalid_argument', message: 'Content blocked by moderation' } }));
    expect(await p.poll({ providerRequestId: 'vid-m', op: 'clip' })).toMatchObject({ kind: 'moderated' });
    server.on('GET', '/v1/videos/vid-x', (_req, res) => sendJson(res, 200, { status: 'expired' }));
    expect(await p.poll({ providerRequestId: 'vid-x', op: 'clip' })).toMatchObject({ kind: 'failed', code: 'expired' });
  });

  it('HTTP problems while polling: 404 ends the request, auth and 5xx throw for the job to handle', async () => {
    const p = provider();
    server.on('GET', '/v1/videos/gone', (_req, res) => sendJson(res, 404, { error: 'not found' }));
    expect(await p.poll({ providerRequestId: 'gone', op: 'clip' })).toMatchObject({ kind: 'failed', code: 'not_found' });
    server.on('GET', '/v1/videos/auth', (_req, res) => sendJson(res, 401, { error: 'bad key' }));
    await expect(p.poll({ providerRequestId: 'auth', op: 'clip' })).rejects.toMatchObject({ code: 'auth', retryable: false });
    server.on('GET', '/v1/videos/busy', (_req, res) => sendJson(res, 503, { error: 'overloaded' }));
    await expect(p.poll({ providerRequestId: 'busy', op: 'clip' })).rejects.toMatchObject({ code: 'unavailable', retryable: true });
    await expect(p.poll({ providerRequestId: '../etc', op: 'clip' })).rejects.toThrow(/not an xAI request id/);
  });

  it('documents no cancel', async () => {
    expect(await provider().cancel({ providerRequestId: 'vid-001', op: 'clip' })).toBe('unsupported');
  });
});

describe('xAI identity stills', () => {
  it('portrait candidates are deferred generations; 202 is pending; the images are downloaded and sniffed', async () => {
    const portrait = await png(5);
    server.on('POST', '/v1/images/generations', (_req, res) => sendJson(res, 200, { request_id: 'img-1' }));
    let polls = 0;
    server.on('GET', '/v1/images/img-1', (_req, res) => {
      polls++;
      if (polls === 1) return sendJson(res, 202, { request_id: 'img-1', status: 'pending' });
      return sendJson(res, 200, { request_id: 'img-1', status: 'done', data: [{ url: 'https://imgen.x.ai/xai-imgen/a.png', mime_type: 'image/png' }], usage: { cost_in_usd_ticks: 400_000_000 } });
    });
    server.on('GET', '/xai-imgen/a.png', (_req, res) => sendBytes(res, portrait, 'image/png'));
    const p = provider();
    const op: GenerationOp = { type: 'portrait_candidates', prompt: 'Photorealistic vertical 9:16 portrait photo of one invented, fictional adult presenter: adult woman, dark bob.', count: 4 };
    const prepared = await p.prepare(op, ctl);
    expect(prepared.body).toEqual({ model: 'grok-imagine-image-2.0', prompt: op.prompt, n: 4, aspect_ratio: '9:16', resolution: '2k', deferred: true, user: USER });
    expect(await p.submit(prepared, { idempotencyKey: KEY_1 })).toMatchObject({ kind: 'accepted', providerRequestId: 'img-1' });
    expect(await p.poll({ providerRequestId: 'img-1', op: 'portrait_candidates' })).toMatchObject({ kind: 'pending' });
    const done = await p.poll({ providerRequestId: 'img-1', op: 'portrait_candidates' });
    expect(done).toMatchObject({ kind: 'succeeded', billedMicroUsd: 40_000 });
    if (done.kind !== 'succeeded') throw new Error('unreachable');
    const file = await p.download(done.outputs[0]!, { op: 'portrait_candidates' });
    expect(file).toMatchObject({ kind: 'png', mime: 'image/png', source: 'https://imgen.x.ai/xai-imgen/a.png' });
    expect(Buffer.compare(Buffer.from(file.bytes), Buffer.from(portrait))).toBe(0);
    expect(server.requests.find((r) => r.path === '/xai-imgen/a.png')?.headers.authorization).toBeUndefined();
  });

  it('reference views are edits: one source as `image`, several as `images`, priced for inputs and output', async () => {
    const p = provider();
    const one = await p.prepare({ type: 'reference_view', prompt: '<IMAGE_0> shows one fictional adult presenter. Side view.', sources: [fx.front] }, ctl);
    expect(one.path).toBe('/v1/images/edits');
    expect(one.body).toMatchObject({ n: 1, deferred: true, aspect_ratio: '9:16', resolution: '2k' });
    expect(one.body.image).toBeDefined();
    expect(one.body.images).toBeUndefined();
    const two = await p.prepare({ type: 'reference_view', prompt: 'Keyframe of the same fictional adult presenter.', sources: [fx.front, fx.side] }, ctl);
    expect((two.body.images as unknown[]).length).toBe(2);
    expect(two.meter).toEqual({ unit: 'image', quantity: 3, model: 'grok-imagine-image-2.0' });
    const q = await p.quote({ type: 'reference_view', prompt: 'x', sources: [fx.front, fx.side] }, { prepared: two });
    expect(q).toMatchObject({ microUsd: 120_000, usd: '0.12', reserveMicroUsd: 150_000, estimateMaxMinor: 15, source: 'published_rate' });
  });

  it('a moderated image and an image without output', async () => {
    const p = provider();
    server.on('GET', '/v1/images/img-m', (_req, res) => sendJson(res, 200, { status: 'done', data: [{ url: null, respect_moderation: false }] }));
    server.on('GET', '/v1/images/img-e', (_req, res) => sendJson(res, 200, { status: 'done', data: [] }));
    server.on('GET', '/v1/images/img-f', (_req, res) => sendJson(res, 200, { status: 'failed', error: { code: 'internal_error', message: 'oops' } }));
    expect(await p.poll({ providerRequestId: 'img-m', op: 'reference_view' })).toMatchObject({ kind: 'moderated' });
    expect(await p.poll({ providerRequestId: 'img-e', op: 'reference_view' })).toMatchObject({ kind: 'failed', code: 'no_output' });
    expect(await p.poll({ providerRequestId: 'img-f', op: 'reference_view' })).toMatchObject({ kind: 'failed', code: 'internal_error' });
  });
});

describe('xAI downloads', () => {
  it('downloads the clip from the documented host and checks it is an MP4', async () => {
    server.on('GET', '/v/clip.mp4', (_req, res) => sendBytes(res, MP4, 'video/mp4'));
    const file = await provider().download({ url: 'https://vidgen.x.ai/v/clip.mp4', mime: 'video/mp4' }, { op: 'clip' });
    expect(file.kind).toBe('mp4');
    expect(file.bytes.byteLength).toBe(MP4.byteLength);
  });

  it('refuses hosts xAI does not use, plain http, redirects elsewhere, oversize files and the wrong file type', async () => {
    const p = provider({ maxVideoBytes: 4_096 });
    await expect(p.download({ url: 'https://evil.example/clip.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
    await expect(p.download({ url: 'http://vidgen.x.ai/clip.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
    await expect(p.download({ url: 'https://user:pw@vidgen.x.ai/clip.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
    expect(server.requests).toHaveLength(0);

    server.on('GET', '/v/redirect.mp4', (_req, res) => {
      res.writeHead(302, { location: 'https://evil.example/stolen.mp4' });
      res.end();
    });
    await expect(p.download({ url: 'https://vidgen.x.ai/v/redirect.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
    expect(server.requests.map((r) => r.path)).toEqual(['/v/redirect.mp4']);

    server.on('GET', '/v/big.mp4', (_req, res) => sendBytes(res, MP4, 'video/mp4'));
    await expect(p.download({ url: 'https://vidgen.x.ai/v/big.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });
    server.on('GET', '/v/chunked.mp4', (_req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.from(MP4.subarray(0, 3_000)));
      res.end(Buffer.from(MP4.subarray(3_000, 6_000)));
    });
    await expect(p.download({ url: 'https://vidgen.x.ai/v/chunked.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_refused' });

    server.on('GET', '/v/page.mp4', (_req, res) => sendBytes(res, new TextEncoder().encode('<!doctype html><title>x</title>'), 'video/mp4'));
    await expect(provider().download({ url: 'https://vidgen.x.ai/v/page.mp4', mime: 'video/mp4' }, { op: 'clip' })).rejects.toMatchObject({ code: 'download_failed' });
  });
});

describe('xAI quotes', () => {
  it('list price × seconds, reserved with the margin, in minor units rounded up; another currency needs a rate', async () => {
    const q = await provider().quote(clipOp());
    expect(q).toMatchObject({ usd: '0.32', microUsd: 320_000, reserveMicroUsd: 400_000, estimateMaxMinor: 40, currency: 'USD', source: 'published_rate' });
    expect(q.basis).toContain('4 seconds at $0.08 per second');
    const eur = await createXaiPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'EUR', usdRate: 0.9 }, reserveMargin: 0.25 }).quote(clipOp());
    // 400,000 micro-USD × 0.9 × 100 cents × 1.03 buffer = 37.08 → 38.
    expect(eur).toMatchObject({ estimateMaxMinor: 38, currency: 'EUR' });
    const noRate = createXaiPresenterProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'EUR' } });
    await expect(noRate.quote(clipOp())).rejects.toMatchObject({ code: 'missing_quote' });
  });
});

describe('xAI speech', () => {
  function voice() {
    return createXaiVoiceProvider({ apiKey: KEY, now: () => NOW, cost: { currency: 'USD' }, fetch: server.mappedFetch(HOSTS), ttsTimeoutMs: 300 });
  }
  const eve = { kind: 'preset' as const, provider: 'xai' as const, voiceId: 'eve', language: 'en', speed: 1 };

  it('asks for 48 kHz WAV in the preset voice and returns the audio with its duration', async () => {
    const wav = buildWav(new Int16Array(48_000 * 2), 48_000, 1);
    server.on('POST', '/v1/tts', (_req, res) => sendBytes(res, wav, 'audio/wav'));
    const spoken = await voice().speak('Put dinner [laugh] on the <whisper>calendar</whisper> first.', eve);
    expect(spoken.durationMs).toBe(2_000);
    expect(spoken.text).toBe('Put dinner (laugh) on the calendar first.');
    const req = server.requests[0]!;
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.json).toEqual({ text: spoken.text, voice_id: 'eve', language: 'en', speed: 1, output_format: { codec: 'wav', sample_rate: 48_000 } });
  });

  it('classifies failures: 429 retryable, 400 refused, timeout and 5xx unknown, wrong format refused', async () => {
    const v = voice();
    server.on('POST', '/v1/tts', (_req, res) => sendJson(res, 429, { error: 'slow down' }, { 'retry-after': '3' }));
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'rate_limited', retryable: true, retryAfterMs: 3_000, outcomeUnknown: false });
    server.reset();
    server.on('POST', '/v1/tts', (_req, res) => sendJson(res, 400, { error: 'Unknown voice' }));
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'invalid_request', outcomeUnknown: false });
    server.reset();
    server.on('POST', '/v1/tts', async (_req, res) => {
      await sleep(800);
      sendBytes(res, buildWav(new Int16Array(10), 48_000), 'audio/wav');
    });
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'outcome_unknown', outcomeUnknown: true });
    server.reset();
    server.on('POST', '/v1/tts', (_req, res) => sendJson(res, 500, { error: 'boom' }));
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'outcome_unknown', outcomeUnknown: true });
    server.reset();
    server.on('POST', '/v1/tts', (_req, res) => sendBytes(res, buildWav(new Int16Array(100), 24_000), 'audio/wav'));
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'bad_response' });
    server.reset();
    server.on('POST', '/v1/tts', (_req, res) => sendBytes(res, new TextEncoder().encode('ID3fake-mp3'), 'audio/mpeg'));
    await expect(v.speak('Hello there.', eve)).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('lists the preset voices, cleaned, and prices speech per character', async () => {
    server.on('GET', '/v1/tts/voices', (_req, res) => sendJson(res, 200, { voices: [{ voice_id: 'eve', name: 'Eve' }, { voice_id: 'ara', name: 'Ara\u0000', description: 'Warm' }, { voice_id: 'bad id!', name: 'x' }] }));
    expect(await voice().listVoices()).toEqual([
      { voiceId: 'eve', name: 'Eve' },
      { voiceId: 'ara', name: 'Ara', description: 'Warm' },
    ]);
    // 1,000 characters at $15 per million = $0.015, plus the 25 % margin, rounded up to 2 cents.
    expect(voice().quote('x'.repeat(1_000))).toMatchObject({ microUsd: 15_000, estimateMaxMinor: 2, source: 'published_rate' });
  });

  it('only speaks xAI voices', async () => {
    await expect(voice().speak('Hello.', { ...eve, provider: 'simulator' })).rejects.toThrow(/Only xAI preset voices/);
  });
});

describe('xAI configuration', () => {
  it('needs a key', () => {
    expect(() => createXaiPresenterProvider({ apiKey: ' ', now: () => NOW, cost: { currency: 'USD' } })).toThrow(PresenterVideoError);
  });

  it('accepts a media input only when its bytes match', async () => {
    const bytes = await png(6);
    const ok = mediaInput('ast_ok', bytes);
    const p = provider();
    await expect(p.prepare({ type: 'reference_view', prompt: 'Side view of the same fictional adult presenter.', sources: [ok] }, ctl)).resolves.toBeDefined();
    await expect(p.prepare({ type: 'reference_view', prompt: 'Side view of the same fictional adult presenter.', sources: [{ ...ok, mime: 'image/jpeg' }] }, ctl)).rejects.toThrow(/says image\/jpeg/);
  });
});
