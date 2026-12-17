/**
 * Pure functions of the presenter video layer (presenter-video design §8, §12, §14): settings
 * hash and clip key stability, provider clip lengths, idempotency keys, the price table and its
 * overrides, unit conversions rounded up, settlement rules, prompt templates and WAV helpers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RESERVE_MARGIN,
  PROMPT_TEMPLATE,
  buildClipPrompt,
  buildIdempotencyKey,
  buildQuote,
  buildSilentMotionPrompt,
  buildWav,
  clipKey,
  findPresenterPrice,
  generationDeadlineMs,
  identityHandleSchema,
  imageTags,
  isValidIdempotencyKey,
  loadPresenterPriceTable,
  loadReserveMargin,
  microUsdToMinor,
  microUsdToUsdString,
  padWav,
  parseWav,
  pollDelayMs,
  promptSafe,
  providerClipSeconds,
  pseudonymousUser,
  settingsHash,
  settleGeneration,
  simulatedSpeechWav,
  ticksToMicroUsd,
  ttsSafeText,
  usdToMicroUsd,
  type IdentityHandle,
} from '@/server/providers/presenter-video';
import { identityFixture } from './fake-server';

afterEach(() => vi.restoreAllMocks());

function shuffled<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).reverse()) as T;
}

describe('settings hash and clip key', () => {
  it('ignore key order and change with anything that changes the look or the voice', async () => {
    const { identity } = await identityFixture('xai');
    const base = settingsHash(identity);
    expect(settingsHash(shuffled(identity))).toBe(base);
    expect(settingsHash({ ...identity, models: shuffled(identity.models) })).toBe(base);
    const changes: IdentityHandle[] = [
      { ...identity, references: [{ ...identity.references[0]!, sha256: 'f'.repeat(64) }, identity.references[1]!] },
      { ...identity, keyframes: { ...identity.keyframes, close_up: { assetId: 'x', sha256: 'e'.repeat(64) } } },
      { ...identity, voice: { kind: 'preset', provider: 'xai', voiceId: 'ara', language: 'en', speed: 1 } },
      { ...identity, styleLine: 'evening kitchen, warm light' },
      { ...identity, appearance: 'adult man in his forties, grey beard' },
      { ...identity, promptTemplate: { version: 'presenter-prompts.v2', sha256: 'd'.repeat(64) } },
      { ...identity, models: { ...identity.models, video: 'grok-imagine-video-1.5' } },
    ];
    for (const changed of changes) expect(settingsHash(changed)).not.toBe(base);
    // The asset id is not part of the look: the bytes (sha256) are.
    expect(settingsHash({ ...identity, references: identity.references.map((r) => ({ ...r, assetId: `${r.assetId}_copy` })) })).toBe(base);
  });

  it('a clip key changes with the line and the shot, not with a length the provider rounds the same way', async () => {
    const { identity } = await identityFixture('xai');
    const clip = { line: 'What needs to happen before Thursday dinner?', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera', durationMs: 3_200 } as const;
    const key = clipKey(identity, clip);
    expect(clipKey(identity, { ...clip, line: `  ${clip.line} ` })).toBe(key);
    expect(clipKey(identity, { ...clip, durationMs: 3_800 })).toBe(key); // both 4 s on xAI
    expect(clipKey(identity, { ...clip, durationMs: 4_200 })).not.toBe(key);
    expect(clipKey(identity, { ...clip, line: 'Put dinner on the calendar first.' })).not.toBe(key);
    expect(clipKey(identity, { ...clip, framing: 'medium' })).not.toBe(key);
    expect(clipKey(identity, { ...clip, voiceLine: { sha256: 'a'.repeat(64) } })).not.toBe(key);
    expect(clipKey({ ...identity, voice: { kind: 'none' } }, clip)).not.toBe(key);
    const higgs = (await identityFixture('higgsfield')).identity;
    expect(clipKey(higgs, { ...clip, durationMs: 2_000 })).toBe(clipKey(higgs, { ...clip, durationMs: 4_900 })); // both 5 s on Wan 2.6
  });

  it('a silent shot reuses its clip when only its caption changes: the line is never in its request', async () => {
    const { identity } = await identityFixture('xai');
    const silent = { line: 'Tap the link in the post.', speech: 'silent', framing: 'medium', camera: 'static', action: 'gestures_down', durationMs: 3_000 } as const;
    const other = { ...silent, line: 'See every page before you buy.' };
    expect(clipKey(identity, other)).toBe(clipKey(identity, silent));
    // The requests are the same too: neither prompt carries the caption.
    expect(buildClipPrompt({ appearance: identity.appearance, styleLine: identity.styleLine, clip: other, referenceCount: 2 })).toBe(
      buildClipPrompt({ appearance: identity.appearance, styleLine: identity.styleLine, clip: silent, referenceCount: 2 }),
    );
    expect(buildSilentMotionPrompt(other)).toBe(buildSilentMotionPrompt(silent));
    // A talking shot's words are its clip.
    expect(clipKey(identity, { ...other, speech: 'lip_sync' })).not.toBe(clipKey(identity, { ...silent, speech: 'lip_sync' }));
  });

  it('provider clip lengths follow each model', () => {
    expect([2_000, 3_200, 8_000].map((ms) => providerClipSeconds('xai', 'lip_sync', ms))).toEqual([2, 4, 8]);
    expect([2_000, 5_000, 5_001, 8_000].map((ms) => providerClipSeconds('higgsfield', 'lip_sync', ms))).toEqual([5, 5, 10, 10]);
    expect([2_000, 6_500].map((ms) => providerClipSeconds('higgsfield', 'silent', ms))).toEqual([3, 7]);
    expect(providerClipSeconds('simulator', 'silent', 2_500)).toBe(3);
    expect(() => providerClipSeconds('xai', 'silent', 0)).toThrow();
  });

  it('the identity schema holds the binding rules', async () => {
    const { identity } = await identityFixture('xai');
    expect(identityHandleSchema.safeParse(identity).success).toBe(true);
    expect(identityHandleSchema.safeParse({ ...identity, references: [...identity.references].reverse() }).success).toBe(false);
    expect(identityHandleSchema.safeParse({ ...identity, identity: { kind: 'simulated' } }).success).toBe(false);
    expect(identityHandleSchema.safeParse({ ...identity, seed: 5 }).success).toBe(false);
    expect(identityHandleSchema.safeParse({ ...identity, voice: { kind: 'preset', provider: 'simulator', voiceId: 'x', language: 'en', speed: 1 } }).success).toBe(false);
    expect(identityHandleSchema.safeParse({ ...identity, provider: 'xai', identity: { kind: 'soul_id', modelVersion: 'v2', customReferenceId: '3f9a1c2e-0000', styleId: '3db34ab5-3439', strength: 1 } }).success).toBe(false);
  });
});

describe('idempotency keys and request bookkeeping', () => {
  it('ais.<ws8>.<op>.<output12>.<attempt>, visible ASCII, at most 80 characters', () => {
    const key = buildIdempotencyKey({ workspaceId: 'ws_abc', op: 'clip', outputKey: 'clipkey-123', attemptNo: 2 });
    expect(key).toMatch(/^ais\.[0-9a-f]{8}\.clip\.[0-9a-f]{12}\.2$/);
    expect(key.length).toBeLessThanOrEqual(80);
    expect(isValidIdempotencyKey(key)).toBe(true);
    expect(buildIdempotencyKey({ workspaceId: 'ws_abc', op: 'clip', outputKey: 'clipkey-123', attemptNo: 2 })).toBe(key);
    expect(buildIdempotencyKey({ workspaceId: 'ws_abc', op: 'clip', outputKey: 'clipkey-123', attemptNo: 3 })).not.toBe(key);
    expect(buildIdempotencyKey({ workspaceId: 'ws_other', op: 'clip', outputKey: 'clipkey-123', attemptNo: 2 })).not.toBe(key);
    expect(buildIdempotencyKey({ workspaceId: 'ws_abc', op: 'voice_line', outputKey: 'x', attemptNo: 1 })).toContain('.vl.');
    for (const bad of ['', 'has space', 'tab\tkey', 'é', 'x'.repeat(256)]) expect(isValidIdempotencyKey(bad)).toBe(false);
    expect(() => buildIdempotencyKey({ workspaceId: 'ws', op: 'clip', outputKey: 'k', attemptNo: 0 })).toThrow();
  });

  it('the provider user is pseudonymous and stable', () => {
    expect(pseudonymousUser('ws_abc')).toBe(pseudonymousUser('ws_abc'));
    expect(pseudonymousUser('ws_abc')).not.toBe(pseudonymousUser('ws_abd'));
    expect(pseudonymousUser('ws_abc')).toMatch(/^ais-[0-9a-f]{16}$/);
  });

  it('polling slows down per provider, with bounded jitter; deadlines per operation', () => {
    const higgs = [1, 2, 3, 6, 20].map((n) => pollDelayMs('higgsfield', 'clip', n, 'r1'));
    expect(higgs[0]).toBeGreaterThanOrEqual(2_000);
    expect(higgs[0]).toBeLessThanOrEqual(2_400);
    expect(higgs[4]).toBeLessThanOrEqual(12_000);
    expect(pollDelayMs('xai', 'clip', 1, 'r1')).toBeGreaterThanOrEqual(5_000);
    expect(pollDelayMs('xai', 'clip', 50, 'r1')).toBeLessThanOrEqual(18_000);
    expect(pollDelayMs('higgsfield', 'identity_training', 1)).toBeGreaterThanOrEqual(30_000);
    expect(pollDelayMs('higgsfield', 'clip', 3, 'r1')).toBe(pollDelayMs('higgsfield', 'clip', 3, 'r1'));
    expect(generationDeadlineMs('clip')).toBe(30 * 60_000);
    expect(generationDeadlineMs('identity_training')).toBe(90 * 60_000);
  });
});

describe('prices and money', () => {
  it('the built-in table has the documented list prices', () => {
    const table = loadPresenterPriceTable('');
    expect(findPresenterPrice(table, 'xai', 'grok-imagine-video-1.5-2026-05-30', 'second')?.usd).toBe(0.08);
    expect(findPresenterPrice(table, 'xai', 'grok-imagine-image-2.0', 'image')?.usd).toBe(0.04);
    expect(findPresenterPrice(table, 'higgsfield', 'wan/v2.6/image-to-video', 'second', '720p')?.usd).toBe(0.0752);
    expect(findPresenterPrice(table, 'higgsfield', 'wan/v2.6/image-to-video', 'second', '1080p')?.usd).toBe(0.1129);
    expect(findPresenterPrice(table, 'higgsfield', 'soul-id', 'request')?.usd).toBe(2.5);
    expect(findPresenterPrice(table, 'xai', 'unknown-model', 'second')).toBeNull();
  });

  it('PRESENTER_VIDEO_PRICE_OVERRIDES replaces or adds rows; an invalid value keeps the built-in prices', () => {
    const table = loadPresenterPriceTable(JSON.stringify([{ provider: 'xai', model: 'grok-imagine-video-1.5-2026-05-30', unit: 'second', usd: 0.1 }, { provider: 'xai', model: 'grok-imagine-video-2.0', unit: 'second', usd: 0.12 }]));
    expect(findPresenterPrice(table, 'xai', 'grok-imagine-video-1.5-2026-05-30', 'second')).toMatchObject({ usd: 0.1, asOf: 'override' });
    expect(findPresenterPrice(table, 'xai', 'grok-imagine-video-2.0', 'second')?.usd).toBe(0.12);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(findPresenterPrice(loadPresenterPriceTable('{nope'), 'xai', 'grok-imagine-video-1.5-2026-05-30', 'second')?.usd).toBe(0.08);
    expect(findPresenterPrice(loadPresenterPriceTable(JSON.stringify([{ provider: 'xai', model: 'm', unit: 'second', usd: -1 }])), 'xai', 'm', 'second')).toBeNull();
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('PRESENTER_VIDEO_RESERVE_MARGIN: 0–2, default 0.25', () => {
    expect(loadReserveMargin(undefined)).toBe(DEFAULT_RESERVE_MARGIN);
    expect(loadReserveMargin('0.4')).toBe(0.4);
    expect(loadReserveMargin('0')).toBe(0);
    expect(loadReserveMargin('-1')).toBe(0.25);
    expect(loadReserveMargin('lots')).toBe(0.25);
  });

  it('ticks, dollars and minor units, always rounded up', () => {
    expect(ticksToMicroUsd(3_200_000_000)).toBe(320_000); // $0.32
    expect(ticksToMicroUsd(1)).toBe(1);
    expect(usdToMicroUsd('0.094')).toBe(94_000);
    expect(usdToMicroUsd('0.0000001')).toBe(1);
    expect(usdToMicroUsd(0.376)).toBe(376_000);
    expect(usdToMicroUsd('12')).toBe(12_000_000);
    expect(usdToMicroUsd('1e3')).toBeNull();
    expect(usdToMicroUsd('-1')).toBeNull();
    expect(microUsdToUsdString(376_000)).toBe('0.376');
    expect(microUsdToUsdString(2_500_000)).toBe('2.5');
    expect(microUsdToMinor(320_000, { currency: 'USD' })).toBe(32);
    expect(microUsdToMinor(320_001, { currency: 'USD' })).toBe(33);
    expect(microUsdToMinor(320_000, { currency: 'EUR' })).toBeNull();
    expect(microUsdToMinor(320_000, { currency: 'EUR', usdRate: 0.9 })).toBe(29); // 28.8
    expect(microUsdToMinor(320_000, { currency: 'EUR', usdRate: 0.9 }, { reserve: true })).toBe(30); // 29.66
    expect(microUsdToMinor(320_000, { currency: 'JPY', usdRate: 150 })).toBe(48); // zero-decimal currency
  });

  it('a quote that cannot be converted is a missing quote (B6)', () => {
    expect(() => buildQuote({ microUsd: 100, margin: 0, conv: { currency: 'GBP' }, source: 'published_rate', basis: 'x' })).toThrow(expect.objectContaining({ code: 'missing_quote' }));
    expect(buildQuote({ microUsd: 320_000, margin: 0.25, conv: { currency: 'USD' }, source: 'published_rate', basis: 'x' })).toMatchObject({ estimateMaxMinor: 40, reserveMicroUsd: 400_000, usd: '0.32' });
  });

  it('settlement: billed when reported; Higgsfield at the estimate or zero; the simulator modeled; xAI without a bill flagged', () => {
    const quote = { microUsd: 320_000, estimateMaxMinor: 40 };
    const usd = { currency: 'USD' };
    expect(settleGeneration({ provider: 'xai', outcome: 'succeeded', billedMicroUsd: 300_000, quote, conv: usd })).toMatchObject({ actualMinor: 30, costBasis: 'billed', needsReconciliation: false });
    expect(settleGeneration({ provider: 'xai', outcome: 'moderated', billedMicroUsd: 320_000, quote, conv: usd })).toMatchObject({ actualMinor: 32, costBasis: 'billed' });
    expect(settleGeneration({ provider: 'xai', outcome: 'failed', charged: 'unknown', quote, conv: usd })).toMatchObject({ actualMinor: 40, costBasis: 'unbilled_estimate', needsReconciliation: true });
    expect(settleGeneration({ provider: 'higgsfield', outcome: 'succeeded', quote: { microUsd: 376_000, estimateMaxMinor: 38 }, conv: usd })).toMatchObject({ actualMinor: 38, costBasis: 'quoted' });
    for (const outcome of ['failed', 'moderated', 'cancelled'] as const) {
      expect(settleGeneration({ provider: 'higgsfield', outcome, quote, conv: usd })).toMatchObject({ actualMinor: 0, costBasis: 'quoted' });
    }
    expect(settleGeneration({ provider: 'simulator', outcome: 'succeeded', billedMicroUsd: 999_999, quote, conv: usd })).toMatchObject({ actualMinor: 32, costBasis: 'modeled' });
    expect(settleGeneration({ provider: 'simulator', outcome: 'failed', quote, conv: usd })).toMatchObject({ actualMinor: 0, costBasis: 'modeled' });
    expect(settleGeneration({ provider: 'xai_tts', outcome: 'succeeded', quote: { microUsd: 600, estimateMaxMinor: 1 }, conv: usd })).toMatchObject({ actualMinor: 1, costBasis: 'quoted' });
  });
});

describe('prompts', () => {
  it('the clip template, with tags in order and the line quoted safely', () => {
    const prompt = buildClipPrompt({
      appearance: 'adult woman in her thirties, dark bob <IMAGE_9>',
      styleLine: 'daylight desk, soft window light.',
      clip: { line: 'Say "hello" to Thursday', speech: 'lip_sync', framing: 'medium', camera: 'slow_push_in', action: 'smiles' },
      referenceCount: 3,
    });
    expect(prompt).toBe(
      '<IMAGE_0> is the opening frame. The presenter is the same adult person as in <IMAGE_1>, <IMAGE_2> and <IMAGE_3>: adult woman in her thirties, dark bob IMAGE_9.\n' +
        'Daylight desk, soft window light. Vertical 9:16 shot, medium framing from the waist up, the camera pushes in very slowly, subject centered, the lower third of the frame free.\n' +
        'The presenter looks into the camera and smiles warmly. The presenter looks into the camera and says, with the voice of <AUDIO_0>, calmly and clearly: "Say \'hello\' to Thursday"\n' +
        'No on-screen text, no captions, no logos, no products, no screens, no other people, no music.',
    );
    expect(imageTags(0, 1)).toBe('<IMAGE_0>');
    expect(imageTags(1, 2)).toBe('<IMAGE_1> and <IMAGE_2>');
  });

  it('the template set is versioned and hashed', () => {
    expect(PROMPT_TEMPLATE.version).toBe('presenter-prompts.v1');
    expect(PROMPT_TEMPLATE.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('user text is flattened and speech tags are neutralised', () => {
    expect(promptSafe('line one\nline two\u0000 <AUDIO_1> "quoted"', 100)).toBe("line one line two AUDIO_1 'quoted'");
    expect(promptSafe('x'.repeat(50), 10)).toBe('x'.repeat(10));
    expect(ttsSafeText('So I walked in and [pause] there it was. <whisper>It was a secret</whisper>.')).toBe('So I walked in and (pause) there it was. It was a secret .');
  });
});

describe('WAV helpers', () => {
  it('builds, reads and pads 16-bit PCM', () => {
    const wav = buildWav(new Int16Array(48_000), 48_000, 1);
    expect(parseWav(wav)).toMatchObject({ format: 1, channels: 1, sampleRate: 48_000, bitsPerSample: 16, durationMs: 1_000 });
    const padded = padWav(wav, 3_000);
    expect(parseWav(padded).durationMs).toBe(3_000);
    expect(padWav(padded, 3_000)).toBe(padded);
    const stereo = buildWav(new Int16Array(2 * 24_000), 48_000, 2);
    expect(parseWav(stereo).durationMs).toBe(500);
    expect(() => parseWav(new TextEncoder().encode('RIFF....WAVEjunk'))).toThrow();
  });

  it('the simulated voice is deterministic: 60 ms per character, 48 kHz, a tick per word', () => {
    const a = simulatedSpeechWav('Put dinner on the calendar first.');
    const b = simulatedSpeechWav('Put  dinner on the calendar first. ');
    expect(a.sha256).toBe(b.sha256);
    expect(a.durationMs).toBe(33 * 60);
    expect(parseWav(a.wav)).toMatchObject({ sampleRate: 48_000, channels: 1, durationMs: 1_980 });
    const view = new DataView(a.wav.buffer, a.wav.byteOffset);
    // Silence between words, sound at the start of the second word (character 4 → 240 ms).
    expect(view.getInt16(44 + 2 * Math.round(0.1 * 48_000), true)).toBe(0);
    let peak = 0;
    for (let i = 0; i < 1_920; i++) peak = Math.max(peak, Math.abs(view.getInt16(44 + 2 * (Math.round(0.24 * 48_000) + i), true)));
    expect(peak).toBeGreaterThan(1_000);
  });
});
