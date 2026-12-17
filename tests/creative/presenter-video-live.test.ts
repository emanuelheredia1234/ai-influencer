/**
 * Realistic presenter with the live adapters, end to end against a local fake HTTP server
 * (presenter-video design §6.2–§6.4, §7, §12, §14): drafting speaks the lines in the preset
 * voice, the render reserves each clip at its quote, the job uploads (Higgsfield) or inlines
 * (xAI) the private inputs, submits once, polls, downloads from the provider's own host, stores
 * the clip and its stills privately, settles quoted (Higgsfield) or billed (xAI) costs, and the
 * local FFmpeg renderer composes the video, which passes the quality review and is approved.
 * Needs FFmpeg (skipped otherwise). Nothing reaches the network.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { presenterVersions } from '@/db/schema';
import { getAsset, getBudgetSummary, readAsset } from '@/server/core';
import {
  approveRealisticLook,
  approveRender,
  approveScript,
  draftScript,
  getQualityReview,
  getRender,
  getRenderPresenterClips,
  HUMAN_ITEMS,
  lookOf,
  PRESENTER_HUMAN_ITEMS,
  requestRender,
  runQualityCheck,
  setChecklistItem,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  type PresenterVersion,
} from '@/server/creative';
import { detectFfmpeg, probeVideo } from '@/server/media';
import { saveCredential } from '@/server/providers/credentials';
import { defaultIdentityModels, pseudonymousUser, settingsHash, simulatedSpeechWav, XAI_VIDEO_MODEL, type IdentityHandle } from '@/server/providers/presenter-video';
import { createLink } from '@/server/traffic';
import { useTestDb } from '../helpers/db';
import { sendBytes, sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { setupMondayMap, type MondayMap } from './helpers';
import { finishedSimulatedLook, passLikenessModel, pointCampaignAt, settleJobs } from './presenter-helpers';

const execFileAsync = promisify(execFile);
const ffmpeg = await detectFfmpeg();
const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai', 'api.higgsfield.ai', 'cdn.higgsfield.ai', 'storage.higgsfield.test'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
const XAI_KEY = 'xai-test-key-0123456789abcdef';

let server: FakeServer;
let clip: Buffer;
const scratch = mkdtempSync(path.join(os.tmpdir(), 'presenter-live-'));

beforeAll(async () => {
  server = await startFakeServer();
  if (!ffmpeg.ok) return;
  // A 6 s 720×1280 talking-head stand-in, long enough for any shot here, whose "speech" (a 440 Hz
  // tone) ends within the shortest shot, as a real clip's line does: the soundtrack check fails a
  // clip still speaking when its scene ends.
  const file = path.join(scratch, 'clip.mp4');
  await execFileAsync(ffmpeg.path, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x5B6CB5:s=720x1280:r=30:d=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart', file,
  ]);
  clip = readFileSync(file);
}, 60_000);
afterAll(async () => {
  await server.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** xAI speech: a 48 kHz WAV as long as the words take. */
function ttsRoute(): FakeRequest[] {
  const calls: FakeRequest[] = [];
  server.on('POST', '/v1/tts', (req, res) => {
    calls.push(req);
    sendBytes(res, simulatedSpeechWav(String((req.json as { text?: string }).text ?? '')).wav, 'audio/wav');
  });
  return calls;
}

/**
 * A finished simulated look, re-labelled as made with `provider` (its stills stand in for the
 * provider's), speaking with xAI's preset voice "eve", then approved with both grants. Done
 * before the keys are saved: with a key, the simulator is no longer offered.
 */
async function liveLook(m: MondayMap, provider: 'xai' | 'higgsfield'): Promise<PresenterVersion> {
  const version = await finishedSimulatedLook(m, { voice: false });
  const handle: IdentityHandle = {
    ...lookOf(version)!,
    provider,
    identity: { kind: 'reference_set' },
    models: defaultIdentityModels(provider),
    voice: { kind: 'preset', provider: 'xai', voiceId: 'eve', language: 'en', speed: 1 },
    ...(provider === 'higgsfield' ? { seed: 4242 } : {}),
  };
  await withSystem((tx) =>
    tx
      .update(presenterVersions)
      .set({ renderingSettings: { ...version.renderingSettings, presenterVideo: handle }, voiceMode: 'licensed_voice' })
      .where(eq(presenterVersions.id, version.id)),
  );
  const approved = await approveRealisticLook(m.ctx, version.id, { attestLikeness: true, attestVoice: true });
  await pointCampaignAt(m, approved.id);
  await saveCredential(m.ctx, 'xai', XAI_KEY);
  if (provider === 'higgsfield') await saveCredential(m.ctx, 'higgsfield', HF_KEY);
  return approved;
}

async function approveAllItems(m: MondayMap, renderId: string, creativeId: string): Promise<void> {
  await createLink(m.ctx, {
    campaignId: m.campaign.id,
    creativeId,
    placementCode: 'P1',
    channel: 'tiktok',
    destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
    destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
  });
  await runQualityCheck(m.ctx, renderId);
  const review = (await getQualityReview(m.ctx, { renderId }))!;
  for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, review.id, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
  for (const h of PRESENTER_HUMAN_ITEMS) await setChecklistItem(m.ctx, review.id, { key: h.key, status: 'pass' });
}

describe.skipIf(!ffmpeg.ok)('creative: realistic presenter with the live adapters (fake servers)', () => {
  useTestDb({ postgres: true });

  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
    // The real local FFmpeg renderer composes: a live provider is never paid for clips that cannot be composed.
    setVideoRendererOverride(null);
  });
  afterEach(() => {
    setPresenterProviderOverrides(null);
    setVideoRendererOverride(null);
  });

  it('Higgsfield: talking shots driven by the approved voice lines (Wan 2.6), quoted and settled at the estimate, composed and approved', async () => {
    const m = await setupMondayMap();
    const version = await liveLook(m, 'higgsfield');
    const look = lookOf(version)!;
    const tts = ttsRoute();
    let uploads = 0;
    server.on('POST', '/files/generate-upload-url', (req, res) => {
      uploads++;
      const type = (req.json as { content_type: string }).content_type;
      sendJson(res, 200, {
        public_url: `https://cdn.higgsfield.ai/input/${uploads}.${type === 'audio/wav' ? 'wav' : 'png'}`,
        upload_url: `https://storage.higgsfield.test/put/${uploads}`,
        upload_headers: { 'Content-Type': type },
      });
    });
    server.on('PUT', /^\/put\/\d+$/, (_req, res) => {
      res.writeHead(200);
      res.end();
    });
    server.on('POST', '/estimate/wan/v2.6/image-to-video', (_req, res) => sendJson(res, 200, { usd: '0.376' }));
    const submits: FakeRequest[] = [];
    server.on('POST', '/wan/v2.6/image-to-video', (req, res) => {
      submits.push(req);
      const id = `5a17a243-e457-4075-895b-b68f3cda53${String(submits.length).padStart(2, '0')}`;
      sendJson(res, 200, { status: 'queued', request_id: id, status_url: `https://api.higgsfield.ai/requests/${id}/status` });
    });
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) => {
      const id = req.path.split('/')[2]!;
      sendJson(res, 200, { status: 'completed', request_id: id, video: { url: `https://cdn.higgsfield.ai/out/${id}.mp4` } });
    });
    server.on('GET', /^\/out\/[0-9a-f-]+\.mp4$/, (_req, res) => sendBytes(res, clip, 'video/mp4'));
    const deletes: string[] = [];
    server.on('DELETE', /^\/requests\/[0-9a-f-]+$/, (req, res) => {
      deletes.push(req.path);
      sendJson(res, 200, {});
    });

    // Drafting: both shots talk, each driven by its spoken line; page scenes get voice-over in the same voice.
    const draft = await draftScript(m.ctx, m.worked.id);
    const shots = draft.storyboard.filter((s) => s.visual.kind === 'presenter_shot');
    expect(shots).toHaveLength(2);
    for (const s of shots) {
      expect(s.visual.presenter?.speech).toBe('lip_sync');
      expect(s.voiceLine).toMatchObject({ assetId: expect.stringMatching(/^ast_/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      // The scene lasts at least its words plus a beat.
      expect(s.endMs - s.startMs).toBeGreaterThanOrEqual(s.voiceLine!.durationMs + 400);
    }
    expect(tts.length).toBe(draft.storyboard.filter((s) => s.line.trim()).length);
    expect(tts.every((r) => r.headers.authorization === `Bearer ${XAI_KEY}` && (r.json as { voice_id: string }).voice_id === 'eve')).toBe(true);
    const rev = await approveScript(m.ctx, draft.id);

    const before = (await getBudgetSummary(m.ctx))!;
    const { render } = await requestRender(m.ctx, rev.id);
    expect(render.status).toBe('preparing');
    // Published Wan 2.6 rate: 5 s × $0.0752 = $0.376 → 38 cents per clip, reserved before anything is sent.
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 76);
    expect(submits).toHaveLength(0);

    await settleJobs(m);
    const done = (await getRender(m.ctx, render.id))!;
    expect(done).toMatchObject({ status: 'succeeded', width: 1080, height: 1920 });
    expect(done.settings).toMatchObject({ simulated: false, presenterSimulated: false });

    // One submit per clip, each with its own Idempotency-Key, the uploaded keyframe and voice line, never inline bytes.
    const clips = await getRenderPresenterClips(m.ctx, render.id);
    expect(submits).toHaveLength(2);
    expect(submits.map((s) => s.headers['idempotency-key']).sort()).toEqual(clips.map((c) => c.generation!.idempotencyKey).sort());
    for (const s of submits) {
      const body = s.json as Record<string, unknown>;
      expect(body).toMatchObject({ image_url: expect.stringMatching(/^https:\/\/cdn\.higgsfield\.ai\/input\/\d+\.png$/), audio_url: expect.stringMatching(/^https:\/\/cdn\.higgsfield\.ai\/input\/\d+\.wav$/), resolution: '720p', seed: 4242 });
      expect(s.headers['hf-expires-after']).toBe('86400');
      expect(s.body.toString('utf8')).not.toContain('base64');
    }
    for (const c of clips) {
      expect(c.generation).toMatchObject({ provider: 'higgsfield', status: 'succeeded', costBasis: 'quoted', actualMinor: 38, settingsHash: settingsHash(look) });
      expect(JSON.stringify(c.generation!.requestBody)).not.toContain('base64');
      expect(await getAsset(m.ctx, c.generation!.outputAssetIds[0]!)).toMatchObject({ kind: 'presenter_clip', publicOk: false, width: 720, height: 1280 });
      expect(c.generation!.stillAssetIds).toHaveLength(3);
    }
    // The provider's copies are deleted once stored; the money is settled at the estimate.
    expect(deletes).toHaveLength(2);
    const after = (await getBudgetSummary(m.ctx))!;
    expect([after.reservedMinor, after.spentMinor - before.spentMinor]).toEqual([before.reservedMinor, 76]);
    expect(done.actualCostMinor).toBe(76);

    // The composed video speaks: our approved WAVs drive the soundtrack.
    const video = (await getAsset(m.ctx, done.videoAssetId!))!;
    expect(video.meta).toMatchObject({ simulated: false, containsGeneratedPerson: true });
    const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    const byKey = new Map(review.checklist.map((c) => [c.key, c]));
    expect(byKey.get('presenter_settings_match')).toMatchObject({ status: 'pass', note: expect.stringContaining('2 clips') });
    expect(byKey.get('real_render')?.status).toBe('pass');
    expect(byKey.get('disclosure_frame0')?.status).toBe('pass');
    expect(byKey.get('audio_track')?.status).toBe('pass');
    expect(byKey.get('presenter_continuity')!.evidence!.assetIds).toEqual(expect.arrayContaining([look.references[0]!.assetId, ...clips.flatMap((c) => c.generation!.stillAssetIds)]));

    await approveAllItems(m, render.id, m.worked.id);
    expect((await approveRender(m.ctx, render.id)).status).toBe('succeeded');
    expect((await getAsset(m.ctx, done.videoAssetId!))!.publicOk).toBe(true);
    for (const c of clips) expect((await getAsset(m.ctx, c.generation!.outputAssetIds[0]!))!.publicOk).toBe(false);
  }, 240_000);

  it('xAI: lip-synced shots in the preset voice, inputs inlined (never public URLs), billed cost settled, composed and approved', async () => {
    const m = await setupMondayMap();
    await liveLook(m, 'xai');
    const tts = ttsRoute();
    const submits: FakeRequest[] = [];
    server.on('POST', '/v1/videos/generations', (req, res) => {
      submits.push(req);
      sendJson(res, 200, { request_id: `vid-${submits.length}` });
    });
    const polls = new Map<string, number>();
    server.on('GET', /^\/v1\/videos\/vid-\d+$/, (req, res) => {
      const id = req.path.split('/').pop()!;
      polls.set(id, (polls.get(id) ?? 0) + 1);
      if (polls.get(id) === 1) return sendJson(res, 200, { status: 'pending', progress: 30 });
      sendJson(res, 200, {
        status: 'done',
        model: XAI_VIDEO_MODEL,
        video: { url: `https://vidgen.x.ai/xai-vidgen-bucket/${id}.mp4`, duration: 6, respect_moderation: true },
        usage: { cost_in_usd_ticks: 3_200_000_000 },
      });
    });
    server.on('GET', /^\/xai-vidgen-bucket\/vid-\d+\.mp4$/, (_req, res) => sendBytes(res, clip, 'video/mp4'));

    const draft = await draftScript(m.ctx, m.worked.id);
    const shots = draft.storyboard.filter((s) => s.visual.kind === 'presenter_shot');
    expect(shots.map((s) => s.visual.presenter?.speech)).toEqual(['lip_sync', 'lip_sync']);
    // xAI speaks its own shots: only the page scenes are narrated by TTS.
    for (const s of shots) expect(s.voiceLine).toBeUndefined();
    expect(tts.length).toBe(draft.storyboard.filter((s) => s.visual.kind !== 'presenter_shot' && s.line.trim()).length);
    const rev = await approveScript(m.ctx, draft.id);

    const before = (await getBudgetSummary(m.ctx))!;
    const { render } = await requestRender(m.ctx, rev.id);
    const shotSeconds = shots.map((s) => Math.ceil((s.endMs - s.startMs) / 1000));
    // $0.08 per second with the 25 % margin, rounded up per clip.
    const reserved = shotSeconds.reduce((sum, sec) => sum + Math.ceil(sec * 8 * 1.25), 0);
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + reserved);

    await settleJobs(m);
    const done = (await getRender(m.ctx, render.id))!;
    expect(done).toMatchObject({ status: 'succeeded' });
    expect(submits).toHaveLength(2);
    // Each shot's approved line is in exactly the prompt of its clip.
    for (const shot of shots) expect(submits.filter((s) => (s.json as { prompt: string }).prompt.includes(shot.line.trim()))).toHaveLength(1);
    for (const s of submits) {
      const body = s.json as { model: string; image: { url: string }; reference_images: { url: string }[]; reference_audios: { voice_id: string }[]; duration: number; aspect_ratio: string; resolution: string; user: string; prompt: string };
      expect(body).toMatchObject({ model: XAI_VIDEO_MODEL, aspect_ratio: '9:16', resolution: '720p', user: pseudonymousUser(m.ctx.workspaceId), reference_audios: [{ voice_id: 'eve' }] });
      expect(body.image.url).toMatch(/^data:image\/png;base64,/);
      expect(body.reference_images.every((r) => r.url.startsWith('data:image/png;base64,'))).toBe(true);
      expect(shotSeconds).toContain(body.duration);
      // No idempotency for xAI: no key is claimed.
      expect(s.headers['idempotency-key']).toBeUndefined();
    }
    const clips = await getRenderPresenterClips(m.ctx, render.id);
    for (const c of clips) {
      expect(c.generation).toMatchObject({ provider: 'xai', status: 'succeeded', costBasis: 'billed', billedMicroUsd: 320_000, actualMinor: 32 });
      // The stored request keeps ids and hashes of the inputs, never their bytes.
      expect(JSON.stringify(c.generation!.requestBody)).not.toContain('base64');
      expect(c.generation!.providerMeta.model).toBe(XAI_VIDEO_MODEL);
    }
    const after = (await getBudgetSummary(m.ctx))!;
    expect([after.reservedMinor, after.spentMinor - before.spentMinor]).toEqual([before.reservedMinor, 64]);
    expect(done.actualCostMinor).toBe(64);
    // The clip's own speech is in the soundtrack.
    const { bytes } = await readAsset(m.ctx, done.videoAssetId!, { purpose: 'test' });
    expect(probeVideo(bytes).audio).toBeTruthy();

    const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    const byKey = new Map(review.checklist.map((c) => [c.key, c]));
    expect(byKey.get('presenter_settings_match')?.status).toBe('pass');
    expect(byKey.get('presenter_speech_matches_line')?.status).toBe('pending');
    await approveAllItems(m, render.id, m.worked.id);
    expect((await approveRender(m.ctx, render.id)).status).toBe('succeeded');
  }, 240_000);
});
