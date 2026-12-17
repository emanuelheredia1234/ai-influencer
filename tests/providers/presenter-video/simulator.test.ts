/**
 * The presenter video simulator (presenter-video design §9, §14): durable state in
 * simulator_records, idempotent submits, a timeline driven by the injected clock, deterministic
 * stills, clips and speech, failure injection for tests, and results that are always simulated.
 * Runs on PGlite, and on Postgres when TEST_DATABASE_URL is set.
 */
import { describe, expect, it } from 'vitest';
import { probeVideo } from '@/server/media/video/probe';
import { detectFfmpeg } from '@/server/media/video/ffmpeg';
import {
  createPresenterSimulator,
  createSimulatedVoiceProvider,
  isWav,
  parseWav,
  pseudonymousUser,
  scriptPresenterSimulator,
  type ClipSpec,
  type GenerationOp,
  type PollOutcome,
  type PresenterSimulatorOptions,
  type SimulatedOutcome,
} from '@/server/providers/presenter-video';
import { useTestDb as attachTestDb } from '../../helpers/db';
import { createTestWorkspace, fixedClock, type TestClock } from '../../helpers/factories';
import { ALLOWED, identityFixture } from './fake-server';

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

async function setup(opts: Partial<PresenterSimulatorOptions> = {}) {
  const clock: TestClock = fixedClock('2026-12-16T12:00:00.000Z');
  const { ctx } = await createTestWorkspace({ now: clock.now });
  const sim = createPresenterSimulator(ctx, { cost: { currency: 'USD' }, reserveMargin: 0.25, ...opts });
  const ctl = { user: pseudonymousUser(ctx.workspaceId), allowedNames: ALLOWED };
  return { ctx, clock, sim, ctl };
}

function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const portraits: GenerationOp = { type: 'portrait_candidates', prompt: 'Photorealistic vertical 9:16 portrait photo of one invented, fictional adult presenter: adult woman, dark bob.', count: 2 };

describe('presenter simulator', () => {
  it('runs on the injected clock: queued, in progress, then finished with deterministic stills', async () => {
    const { sim, clock, ctl } = await setup();
    expect(sim.simulated).toBe(true);
    const prepared = await sim.prepare(portraits, ctl);
    const out = await sim.submit(prepared, { idempotencyKey: 'ais.test.pc.1' });
    expect(out).toMatchObject({ kind: 'accepted', meta: { replay: false, simulated: true } });
    if (out.kind !== 'accepted') throw new Error('unreachable');
    expect(out.providerRequestId).toMatch(/^sim_[0-9a-f]{16}$/);
    const ref = { providerRequestId: out.providerRequestId, op: 'portrait_candidates' as const };

    clock.advance(500);
    expect(await sim.poll(ref)).toEqual({ kind: 'pending', progress: 0, providerStatus: 'queued' });
    clock.advance(1_500);
    expect(await sim.poll(ref)).toMatchObject({ kind: 'pending', providerStatus: 'in_progress', progress: 33 });
    clock.advance(2_000);
    const done = await sim.poll(ref);
    expect(done).toMatchObject({ kind: 'succeeded', model: 'sim-image-1', meta: { simulated: true } });
    if (done.kind !== 'succeeded') throw new Error('unreachable');
    expect(done.billedMicroUsd).toBeUndefined();
    expect(done.outputs).toHaveLength(2);
    expect(pngSize(done.outputs[0]!.inline!)).toEqual({ width: 1080, height: 1920 });
    expect(Buffer.compare(Buffer.from(done.outputs[0]!.inline!), Buffer.from(done.outputs[1]!.inline!))).not.toBe(0);
    const again = (await sim.poll(ref)) as Extract<PollOutcome, { kind: 'succeeded' }>;
    expect(Buffer.compare(Buffer.from(again.outputs[0]!.inline!), Buffer.from(done.outputs[0]!.inline!))).toBe(0);
    const file = await sim.download(done.outputs[0]!, { op: 'portrait_candidates' });
    expect(file).toMatchObject({ kind: 'png', mime: 'image/png', source: 'inline' });
  });

  it('is idempotent like Higgsfield: the same key returns the same request; a changed body is refused', async () => {
    const { sim, ctl } = await setup();
    const prepared = await sim.prepare(portraits, ctl);
    const first = await sim.submit(prepared, { idempotencyKey: 'ais.test.pc.2' });
    const replay = await sim.submit(prepared, { idempotencyKey: 'ais.test.pc.2' });
    expect(replay).toMatchObject({ kind: 'accepted', meta: { replay: true } });
    expect(first.kind === 'accepted' && replay.kind === 'accepted' && first.providerRequestId === replay.providerRequestId).toBe(true);
    const changed = await sim.prepare({ ...portraits, count: 4 } as GenerationOp, ctl);
    expect(await sim.submit(changed, { idempotencyKey: 'ais.test.pc.2' })).toMatchObject({ kind: 'unknown', resendSafe: false, code: 'idempotency_mismatch' });
    await expect(sim.submit(prepared, { idempotencyKey: 'has space' })).rejects.toThrow(/visible ASCII/);
  });

  it('keeps its state in the database, not in memory: a second simulator instance sees the request', async () => {
    const { ctx, sim, clock, ctl } = await setup();
    const out = await sim.submit(await sim.prepare(portraits, ctl), { idempotencyKey: 'ais.test.pc.3' });
    clock.advance(5_000);
    const other = createPresenterSimulator(ctx, { cost: { currency: 'USD' } });
    expect(await other.poll({ providerRequestId: out.kind === 'accepted' ? out.providerRequestId : '', op: 'portrait_candidates' })).toMatchObject({ kind: 'succeeded' });
  });

  it('a clip is an MP4 of the simulated presenter with the simulated voice (a still without FFmpeg)', async () => {
    const { sim, clock, ctl } = await setup();
    const fx = await identityFixture('simulator');
    const clip: ClipSpec = { sceneId: 'hook', line: 'What needs to happen before Thursday dinner?', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'talks_to_camera', durationMs: 3_200 };
    const op: GenerationOp = { type: 'clip', identity: fx.identity, clip, inputs: { keyframe: fx.closeUp, references: [fx.front, fx.side] } };
    const prepared = await sim.prepare(op, ctl);
    expect(prepared.prompt).toContain('"What needs to happen before Thursday dinner?"');
    expect(prepared.meter).toEqual({ unit: 'second', quantity: 4, model: 'sim-video-1' });
    const out = await sim.submit(prepared, { idempotencyKey: 'ais.test.clip.1' });
    clock.advance(4_000);
    const done = await sim.poll({ providerRequestId: out.kind === 'accepted' ? out.providerRequestId : '', op: 'clip' });
    if (done.kind !== 'succeeded') throw new Error(`expected success, got ${done.kind}`);
    const output = done.outputs[0]!;
    const file = await sim.download(output, { op: 'clip' });
    if ((await detectFfmpeg()).ok) {
      expect(file.kind).toBe('mp4');
      const probe = probeVideo(file.bytes);
      expect(probe.video).toMatchObject({ width: 720, height: 1280 });
      expect(Math.abs(probe.durationMs - 4_000)).toBeLessThanOrEqual(100);
      expect(probe.audio).toBeTruthy();
      // Same request, same bytes.
      const again = (await sim.poll({ providerRequestId: out.kind === 'accepted' ? out.providerRequestId : '', op: 'clip' })) as Extract<PollOutcome, { kind: 'succeeded' }>;
      expect(Buffer.compare(Buffer.from(again.outputs[0]!.inline!), Buffer.from(output.inline!))).toBe(0);
    } else {
      expect(file.kind).toBe('png');
      expect(done.meta.fallback).toBe('still');
    }
  }, 60_000);

  it('can return stills instead of clips, and a simulated identity only', async () => {
    const { sim, clock, ctl } = await setup({ stillClips: true });
    const fx = await identityFixture('simulator');
    const op: GenerationOp = {
      type: 'clip',
      identity: fx.identity,
      clip: { sceneId: 'cta', line: 'Preview Monday Map.', speech: 'silent', framing: 'medium', camera: 'static', action: 'smiles', durationMs: 2_000 },
      inputs: { keyframe: fx.medium, references: [fx.front, fx.side] },
    };
    const out = await sim.submit(await sim.prepare(op, ctl), { idempotencyKey: 'ais.test.clip.2' });
    clock.advance(4_000);
    const done = await sim.poll({ providerRequestId: out.kind === 'accepted' ? out.providerRequestId : '', op: 'clip' });
    expect(done).toMatchObject({ kind: 'succeeded', outputs: [{ mime: 'image/png' }], meta: { fallback: 'still' } });
    const xai = await identityFixture('xai');
    await expect(sim.prepare({ ...op, identity: xai.identity, inputs: { keyframe: xai.medium, references: [xai.front, xai.side] } } as GenerationOp, ctl)).rejects.toThrow(/another provider/);
  });

  it('identity training ends with a simulated reference id', async () => {
    const { sim, clock, ctl } = await setup();
    const fx = await identityFixture('simulator');
    const out = await sim.submit(await sim.prepare({ type: 'identity_training', name: 'ais-pv_1-1', images: [fx.front, fx.side] }, ctl), { idempotencyKey: 'ais.test.train.1' });
    clock.advance(4_000);
    const done = await sim.poll({ providerRequestId: out.kind === 'accepted' ? out.providerRequestId : '', op: 'identity_training' });
    expect(done).toMatchObject({ kind: 'succeeded', outputs: [], meta: { customReferenceId: expect.stringMatching(/^simref-/) } });
  });

  it('quotes at the shadow price, labelled simulated', async () => {
    const { sim } = await setup();
    const fx = await identityFixture('simulator');
    const q = await sim.quote({
      type: 'clip',
      identity: fx.identity,
      clip: { sceneId: 'hook', line: 'Hi.', speech: 'lip_sync', framing: 'close_up', camera: 'static', action: 'nods', durationMs: 3_200 },
      inputs: { keyframe: fx.closeUp, references: [fx.front, fx.side] },
    });
    expect(q).toMatchObject({ source: 'simulated', microUsd: 320_000, estimateMaxMinor: 40 });
    expect(q.basis).toMatch(/^Simulated:/);
  });

  it('can be cancelled while queued only', async () => {
    const { sim, clock, ctl } = await setup();
    const a = await sim.submit(await sim.prepare(portraits, ctl), { idempotencyKey: 'ais.test.c.1' });
    const refA = { providerRequestId: a.kind === 'accepted' ? a.providerRequestId : '', op: 'portrait_candidates' as const };
    expect(await sim.cancel(refA)).toBe('cancelled');
    clock.advance(10_000);
    expect(await sim.poll(refA)).toEqual({ kind: 'cancelled' });
    const b = await sim.submit(await sim.prepare({ ...portraits, count: 1 } as GenerationOp, ctl), { idempotencyKey: 'ais.test.c.2' });
    clock.advance(2_000);
    expect(await sim.cancel({ providerRequestId: b.kind === 'accepted' ? b.providerRequestId : '', op: 'portrait_candidates' })).toBe('too_late');
  });
});

describe('presenter simulator failure injection (tests only)', () => {
  async function run(simulate: SimulatedOutcome) {
    const { sim, clock, ctl } = await setup();
    const prepared = await sim.prepare({ ...portraits, simulate } as GenerationOp, ctl);
    const submitted = await sim.submit(prepared, { idempotencyKey: `ais.test.inject.${simulate}` });
    return { sim, clock, prepared, submitted };
  }

  it('fail and moderated end the attempt without charge', async () => {
    for (const simulate of ['fail', 'moderated'] as const) {
      const { sim, clock, submitted } = await run(simulate);
      clock.advance(5_000);
      const done = await sim.poll({ providerRequestId: submitted.kind === 'accepted' ? submitted.providerRequestId : '', op: 'portrait_candidates' });
      expect(done).toMatchObject({ kind: simulate === 'fail' ? 'failed' : 'moderated', charged: 'no' });
    }
  });

  it('unknown: created but the answer is lost; resending with the same key finds it', async () => {
    const { sim, prepared, submitted } = await run('unknown');
    expect(submitted).toMatchObject({ kind: 'unknown', resendSafe: true });
    expect(await sim.submit(prepared, { idempotencyKey: 'ais.test.inject.unknown' })).toMatchObject({ kind: 'accepted', meta: { replay: true } });
  });

  it('slow stays in progress past the clip deadline', async () => {
    const { sim, clock, submitted } = await run('slow');
    clock.advance(40 * 60_000);
    expect(await sim.poll({ providerRequestId: submitted.kind === 'accepted' ? submitted.providerRequestId : '', op: 'portrait_candidates' })).toMatchObject({ kind: 'pending', providerStatus: 'in_progress' });
  });

  it('reject and busy refuse before anything exists', async () => {
    expect((await run('reject')).submitted).toMatchObject({ kind: 'rejected', retryable: false });
    expect((await run('busy')).submitted).toMatchObject({ kind: 'rejected', retryable: true, retryAfterMs: 5_000 });
  });

  it('a scripted outcome applies to the next new request only', async () => {
    const { ctx, sim, clock, ctl } = await setup();
    await scriptPresenterSimulator(ctx, 'fail');
    const first = await sim.submit(await sim.prepare(portraits, ctl), { idempotencyKey: 'ais.test.script.1' });
    const second = await sim.submit(await sim.prepare({ ...portraits, count: 1 } as GenerationOp, ctl), { idempotencyKey: 'ais.test.script.2' });
    clock.advance(5_000);
    expect(await sim.poll({ providerRequestId: first.kind === 'accepted' ? first.providerRequestId : '', op: 'portrait_candidates' })).toMatchObject({ kind: 'failed' });
    expect(await sim.poll({ providerRequestId: second.kind === 'accepted' ? second.providerRequestId : '', op: 'portrait_candidates' })).toMatchObject({ kind: 'succeeded' });
  });
});

describe('simulated voice', () => {
  it('speaks deterministically at 48 kHz, 60 ms per character, and only for simulated presenters', async () => {
    const voice = createSimulatedVoiceProvider({ cost: { currency: 'USD' } });
    const sim = { kind: 'preset' as const, provider: 'simulator' as const, voiceId: 'sim-calm', language: 'en', speed: 1 };
    const a = await voice.speak('Put dinner on the calendar first.', sim);
    const b = await voice.speak('Put dinner on the calendar first.', sim);
    expect(a.sha256).toBe(b.sha256);
    expect(isWav(a.wav48k)).toBe(true);
    expect(parseWav(a.wav48k)).toMatchObject({ sampleRate: 48_000, durationMs: 1_980 });
    expect(a.durationMs).toBe(1_980);
    await expect(voice.speak('Hello.', { ...sim, provider: 'xai' })).rejects.toThrow(/simulated presenters/);
    expect((await voice.listVoices()).map((v) => v.voiceId)).toEqual(['sim-calm', 'sim-bright']);
    expect(voice.quote('x'.repeat(1_000))).toMatchObject({ source: 'simulated', microUsd: 15_000 });
  });
});
