/**
 * Presenter clips and soundtracks in the video spec: validation, the input hash, the timeline,
 * and the storyboard mapping. No FFmpeg needed: clips are probed from their MP4 index.
 */
import { describe, expect, it } from 'vitest';
import type { StoryboardScene } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import {
  buildSoundtrack,
  encodeWav,
  MediaError,
  PRESENTER_CLIP_BADGE,
  probeVideo,
  RENDERER_VERSION,
  resolveVideoSpec,
  sceneTimeline,
  specFromStoryboard,
  videoInputHash,
  VIDEO_LIMITS,
  type VideoScene,
  type VideoSpec,
} from '@/server/media';
import { pagePng, sampleMp4 } from './helpers';

/** The same video with a `free` box appended: players skip it, but the bytes differ. */
function variant(mp4: Uint8Array, tag: string): Buffer {
  const payload = Buffer.from(tag, 'utf8');
  const box = Buffer.alloc(8 + payload.length);
  box.writeUInt32BE(box.length, 0);
  box.write('free', 4, 'latin1');
  payload.copy(box, 8);
  return Buffer.concat([mp4, box]);
}

const clip = sampleMp4();
const page = pagePng(850, 600);
const sha256 = async (bytes: Uint8Array): Promise<string> => (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');

function presenterSpec(hook: Partial<VideoScene> = {}): VideoSpec {
  return {
    disclosure: { label: 'Ad for Monday Map • AI presenter' },
    presenter: { name: 'Nora', badge: 'FICTIONAL AI HOST' },
    scenes: [
      { id: 'hook', durationMs: 2000, caption: 'What needs to happen before Thursday dinner?', video: { mp4: clip }, ...hook },
      { id: 'page', durationMs: 2000, images: [{ png: page }], caption: 'Put dinner on the calendar first.' },
    ],
  };
}

/** One second of a constant level on both channels, 48 kHz. */
function toneWav(level: number, ms = 1000, opts: { sampleRate?: number; channels?: number } = {}): Uint8Array {
  const channels = opts.channels ?? 2;
  const samples = new Int16Array(Math.round(((opts.sampleRate ?? 48_000) * ms) / 1000) * channels).fill(level);
  return encodeWav(samples, opts);
}

describe('presenter clips in the video spec', () => {
  it('binds the input hash to the exact clip and soundtrack bytes (renderer canvas-pipe/3)', async () => {
    expect(RENDERER_VERSION).toBe('canvas-pipe/3');
    const base = videoInputHash(presenterSpec());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(videoInputHash(presenterSpec())).toBe(base);
    // Giving the recorded sha256 checks the bytes; it changes nothing else.
    expect(videoInputHash(presenterSpec({ video: { mp4: clip, sha256: (await sha256(clip)).toUpperCase(), fit: 'cover' } }))).toBe(base);

    // Same picture, different bytes: a different render.
    const otherClip = videoInputHash(presenterSpec({ video: { mp4: variant(clip, 'attempt 2') } }));
    expect(otherClip).not.toBe(base);

    const total = 4000;
    const quiet = buildSoundtrack({ totalMs: total, segments: [] });
    const voiced = buildSoundtrack({ totalMs: total, segments: [{ startMs: 0, maxMs: 2000, wav: toneWav(8000) }] });
    const withQuiet = videoInputHash({ ...presenterSpec(), audio: { wav: quiet.wav, sha256: quiet.sha256 } });
    const withVoice = videoInputHash({ ...presenterSpec(), audio: { wav: voiced.wav } });
    expect(new Set([base, otherClip, withQuiet, withVoice]).size).toBe(4);
  });

  it('sends a clip used twice once, and names the generated host on the plate', () => {
    const twice: VideoSpec = {
      ...presenterSpec(),
      scenes: [...presenterSpec().scenes, { id: 'cta', durationMs: 2000, caption: 'Preview Monday Map.', video: { mp4: clip } }],
    };
    const resolved = resolveVideoSpec(twice);
    expect(resolved.clips).toHaveLength(1);
    expect(resolved.spec.scenes.map((s) => s.video?.clip)).toEqual([0, undefined, 0]);
    expect(resolved.spec.scenes[0]!.video).toMatchObject({ fit: 'cover', durationMs: probeVideo(clip).video!.durationMs });
    // No text or images are drawn over the clip; its plain background is dark.
    expect(resolved.spec.scenes[0]).toMatchObject({ images: [], burnCaption: true, background: { kind: 'gradient', direction: 'diagonal' } });
    expect(resolved.spec.scenes[0]!.captionCues.length).toBeGreaterThan(0);
    // The plate already says it: one plate for the whole video.
    expect(resolved.spec.clipPresenter).toBeUndefined();
    expect(resolveVideoSpec({ ...twice, presenter: { name: 'Nora', badge: 'Fictional AI host' } }).spec.clipPresenter).toBeUndefined();
    // Any other badge is replaced while a clip is on screen.
    expect(resolveVideoSpec({ ...twice, presenter: { name: 'Nora', badge: 'Your guide' } }).spec.clipPresenter).toEqual({ name: 'Nora', badge: PRESENTER_CLIP_BADGE });
    expect(resolveVideoSpec({ ...twice, presenter: { name: 'Nora' } }).spec.clipPresenter).toEqual({ name: 'Nora', badge: 'FICTIONAL AI HOST' });
    // A spec without clips has neither.
    const plain = resolveVideoSpec({ ...presenterSpec(), scenes: [presenterSpec().scenes[1]!] });
    expect(plain.clips).toEqual([]);
    expect(plain.audio).toBeUndefined();
    expect(plain.spec.clipPresenter).toBeUndefined();
    expect('video' in plain.spec.scenes[0]!).toBe(false);
  });

  it('refuses a presenter scene that would cover the face, drop the words or lose its name plate', () => {
    expect(() => videoInputHash({ ...presenterSpec(), presenter: undefined })).toThrow(/presenter is required when a scene shows a presenter clip/);
    expect(() => videoInputHash(presenterSpec({ headline: 'Monday Map' }))).toThrow(/scenes\.0 shows a presenter clip, so it cannot also have headline/);
    expect(() => videoInputHash(presenterSpec({ eyebrow: 'Hook', cta: 'Buy' }))).toThrow(/cannot also have eyebrow, cta\. They would cover the presenter/);
    expect(() => videoInputHash(presenterSpec({ images: [{ png: page }] }))).toThrow(/cannot also have images/);
    expect(() => videoInputHash(presenterSpec({ caption: '   ' }))).toThrow(/scenes\.0\.caption is required on a scene that shows a presenter clip/);
    expect(() => videoInputHash(presenterSpec({ burnCaption: false }))).toThrow(/scenes\.0\.burnCaption cannot be false/);
    expect(() => videoInputHash(presenterSpec({ video: { mp4: clip, sha256: 'ab'.repeat(32) } }))).toThrow(/does not match its recorded sha256/);
    expect(() => videoInputHash(presenterSpec({ video: { mp4: Buffer.from('not a video') } }))).toThrow(MediaError);
    expect(() => videoInputHash(presenterSpec({ video: { mp4: Buffer.from('not a video') } }))).toThrow(/The presenter clip of scene 1 is not an MP4 video/);
    expect(() => videoInputHash(presenterSpec({ video: { mp4: clip, fit: 'contain' as 'cover' } }))).toThrow(ValidationError);
    const many: VideoSpec = {
      ...presenterSpec(),
      scenes: Array.from({ length: VIDEO_LIMITS.maxClipScenes + 1 }, (_, i) => ({ id: `s${i}`, durationMs: 1000, caption: 'Line.', video: { mp4: clip } })),
    };
    expect(() => videoInputHash(many)).toThrow(/9 scenes show a presenter clip; at most 8 may/);
  });

  it('accepts only a 16-bit 48 kHz stereo soundtrack and says when its length is off', () => {
    const mono = toneWav(1000, 4000, { channels: 1 });
    expect(() => videoInputHash({ ...presenterSpec(), audio: { wav: mono } })).toThrow(/audio\.wav must be a 16-bit PCM WAV at 48 kHz, stereo \(this one is 16-bit pcm, 48000 Hz, mono\)/);
    expect(() => videoInputHash({ ...presenterSpec(), audio: { wav: toneWav(1000, 4000, { sampleRate: 44_100 }) } })).toThrow(/44100 Hz/);
    expect(() => videoInputHash({ ...presenterSpec(), audio: { wav: Buffer.from('RIFF....WAVEjunk') } })).toThrow(MediaError);
    const wav = toneWav(0, 4000);
    expect(() => videoInputHash({ ...presenterSpec(), audio: { wav, sha256: '0'.repeat(64) } })).toThrow(/The soundtrack does not match its recorded sha256/);

    expect(resolveVideoSpec({ ...presenterSpec(), audio: { wav } }).warnings).toEqual([]);
    expect(resolveVideoSpec({ ...presenterSpec(), audio: { wav: toneWav(0, 3000) } }).warnings).toEqual(['The soundtrack is 3.00 s long and the video 4.00 s: the last 1.00 s are silent.']);
    expect(resolveVideoSpec({ ...presenterSpec(), audio: { wav: toneWav(0, 5000) } }).warnings).toEqual(['The soundtrack is 5.00 s long and the video 4.00 s: its last 1.00 s were cut.']);
  });
});

describe('sceneTimeline', () => {
  it('gives each scene its frame-exact start and end, as the renderer cuts them', () => {
    const timeline = sceneTimeline({ scenes: [{ id: 'hook', durationMs: 1234 }, { durationMs: 2000 }, { durationMs: 766 }] });
    expect(timeline).toMatchObject({ fps: 30, totalFrames: 120, totalMs: 4000 });
    expect(timeline.scenes.map((s) => [s.id, s.startFrame, s.frames])).toEqual([
      ['hook', 0, 37],
      ['scene-2', 37, 60],
      ['scene-3', 97, 23],
    ]);
    // 37 frames is 1233.33 ms, not 1234: a voice placed here starts on the scene's first frame.
    expect(timeline.scenes[1]!.startMs).toBeCloseTo(1233.333, 3);
    expect(Math.round(timeline.scenes[1]!.startMs * 48)).toBe(37 * 1600);
    expect(timeline.scenes[2]!.endMs).toBe(4000);
    expect(() => sceneTimeline({ scenes: [{ durationMs: 12.5 }] })).toThrow(/scenes\.0\.durationMs must be a whole number/);
  });
});

describe('specFromStoryboard with presenter clips', () => {
  const storyboard: StoryboardScene[] = [
    { id: 'hook', startMs: 0, endMs: 3000, onScreen: 'Presenter close-up', line: 'What needs to happen before Thursday dinner?', visual: { kind: 'presenter_card' }, claimIds: [] },
    { id: 'page', startMs: 3000, endMs: 8000, onScreen: 'Page 4', line: 'Put dinner on the calendar first.', visual: { kind: 'sample_page', assetId: 'ast_page4' }, claimIds: [] },
    { id: 'offer', startMs: 8000, endMs: 11000, onScreen: 'Offer', line: 'Preview Monday Map.', visual: { kind: 'offer_card' }, claimIds: [] },
  ];
  const extras = { disclosureLabel: 'Ad for Monday Map • AI presenter', productName: 'Monday Map', presenter: { name: 'Nora', badge: 'FICTIONAL AI HOST' }, images: { ast_page4: page } };

  it('turns a presenter scene with a clip into a presenter shot and passes the soundtrack through', () => {
    const soundtrack = buildSoundtrack({ totalMs: 11_000, segments: [] });
    const spec = specFromStoryboard(storyboard, { ...extras, clips: new Map([['hook', { mp4: clip }]]), audio: { wav: soundtrack.wav, sha256: soundtrack.sha256 } });
    expect(spec.scenes[0]).toEqual({ id: 'hook', durationMs: 3000, caption: 'What needs to happen before Thursday dinner?', motion: 'none', video: { mp4: clip } });
    expect(spec.audio).toEqual({ wav: soundtrack.wav, sha256: soundtrack.sha256 });
    expect(resolveVideoSpec(spec).spec.scenes[0]!.video).toMatchObject({ clip: 0 });
    // Without a clip the same scene is the captions-only presenter card.
    expect(specFromStoryboard(storyboard, extras).scenes[0]).toMatchObject({ eyebrow: 'FICTIONAL AI HOST', headline: 'Nora', background: 'wash' });
  });

  it('never puts a face over a product page, an offer or a title, and refuses stray or missing clips', () => {
    expect(() => specFromStoryboard(storyboard, { ...extras, clips: { page: { mp4: clip } } })).toThrow(/Scene 2 \(sample page\) cannot show a presenter clip\. Clips go on presenter scenes only/);
    expect(() => specFromStoryboard(storyboard, { ...extras, clips: { offer: { mp4: clip } } })).toThrow(/Scene 3 \(offer\) cannot show a presenter clip/);
    expect(() => specFromStoryboard(storyboard, { ...extras, clips: { s9: { mp4: clip } } })).toThrow(/given for scene s9, which is not in the storyboard/);
    // An inherited property name is not a clip.
    const inherited = Object.create({ hook: { mp4: clip } }) as Record<string, { mp4: Uint8Array }>;
    expect(specFromStoryboard(storyboard, { ...extras, clips: inherited }).scenes[0]!.video).toBeUndefined();

    // A presenter shot (the scene kind the realistic presenter adds) needs its clip, unless previewing.
    const shot = [{ ...storyboard[0]!, visual: { kind: 'presenter_shot' } as unknown as StoryboardScene['visual'] }, ...storyboard.slice(1)];
    expect(() => specFromStoryboard(shot, extras)).toThrow(/Scene 1 is a presenter shot, and its clip was not provided/);
    expect(specFromStoryboard(shot, { ...extras, missingImages: 'placeholder' }).scenes[0]).toMatchObject({ headline: 'Nora' });
    expect(specFromStoryboard(shot, { ...extras, clips: { hook: { mp4: clip } } }).scenes[0]!.video).toEqual({ mp4: clip });
  });
});
