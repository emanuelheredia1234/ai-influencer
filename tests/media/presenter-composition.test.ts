/**
 * Presenter clips composed by the local renderer (needs FFmpeg; skipped without it). The
 * fixture clips are made here with FFmpeg: a light green frame with a white bar that moves
 * 300 px a second, so a decoded frame tells both that the clip is there and which moment of it.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildSoundtrack,
  decodeClipAudio,
  detectFfmpeg,
  extractClipStills,
  probeVideo,
  readImageSize,
  renderStill,
  renderVideo,
  sceneTimeline,
  videoInputHash,
  wavInfo,
  type VideoScene,
  type VideoSpec,
} from '@/server/media';
import { childFfmpegPids } from './helpers';

const execFileAsync = promisify(execFile);
const ffmpeg = await detectFfmpeg();
const skip = !ffmpeg.ok;
const title = (name: string) => `${name}${skip ? ' (skipped: FFmpeg not found)' : ''}`;

const W = 1080;
const H = 1920;
const FRAME_RGB = W * H * 3;
/** Render temp directories land here, so "nothing left behind" can be checked exactly. */
const workDir = mkdtempSync(path.join(os.tmpdir(), 'presenter-test-'));
/** Fixtures and decoded check files. */
const scratch = mkdtempSync(path.join(os.tmpdir(), 'presenter-fixtures-'));
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const clips: { long?: Buffer; short?: Buffer; silent?: Buffer } = {};

/**
 * 720×1280 at 30 fps (scaled ×1.5 to fill the frame, nothing cropped): light green, with a
 * 40 px white bar whose left edge is at 300 px × the clip's second. A 440 Hz tone unless silent.
 */
async function makeClip(name: string, seconds: number, audio: boolean): Promise<Buffer> {
  const file = path.join(scratch, name);
  await execFileAsync(ffmpeg.path, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=0x7FD3A0:s=720x1280:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `color=c=white:s=40x1280:r=30:d=${seconds}`,
    ...(audio ? ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`] : []),
    '-filter_complex', "[0][1]overlay=x='t*300':y=0:shortest=1[v]",
    '-map', '[v]', ...(audio ? ['-map', '2:a', '-c:a', 'aac', '-b:a', '96k'] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', file,
  ]);
  return readFileSync(file);
}

beforeAll(async () => {
  if (skip) return;
  [clips.long, clips.short, clips.silent] = await Promise.all([makeClip('long.mp4', 3, true), makeClip('short.mp4', 1, true), makeClip('silent.mp4', 1, false)]);
}, 60_000);

let checks = 0;
/** Decode frames of an MP4 (ascending frame numbers) to RGB, the way a player shows them. */
async function decodeFrames(mp4: Buffer, frames: number[]): Promise<Map<number, Buffer>> {
  const file = path.join(scratch, `check-${++checks}.mp4`);
  writeFileSync(file, mp4);
  try {
    const select = frames.map((n) => `eq(n\\,${n})`).join('+');
    const { stdout } = await execFileAsync(
      ffmpeg.path,
      ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-vf', `select=${select}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: frames.length * FRAME_RGB + 1024 },
    );
    expect(stdout.length).toBe(frames.length * FRAME_RGB);
    return new Map(frames.map((n, i) => [n, stdout.subarray(i * FRAME_RGB, (i + 1) * FRAME_RGB)]));
  } finally {
    rmSync(file, { force: true });
  }
}

type Rgb = [number, number, number];
const at = (frame: Buffer, x: number, y: number): Rgb => {
  const i = (y * W + x) * 3;
  return [frame[i]!, frame[i + 1]!, frame[i + 2]!];
};
const brightness = ([r, g, b]: Rgb): number => (r + g + b) / 3;
const isClipGreen = ([r, g, b]: Rgb): boolean => g > 150 && g > r + 30 && g > b + 20;
const isWhite = (p: Rgb): boolean => p.every((c) => c > 200);
/** Pixels in a box that match. */
function count(frame: Buffer, box: { x: number; y: number; w: number; h: number }, match: (p: Rgb) => boolean): number {
  let n = 0;
  for (let y = box.y; y < box.y + box.h; y += 1) for (let x = box.x; x < box.x + box.w; x += 1) if (match(at(frame, x, y))) n++;
  return n;
}

/**
 * The labels and the caption, read from a frame: the disclosure pill (dark, with white text),
 * the name plate (light, violet edge, the badge in grey), the caption box (dark, white text).
 */
function expectLabelsAndCaption(frame: Buffer, where: string): void {
  expect(brightness(at(frame, 78, 232)), `${where}: disclosure pill`).toBeLessThan(90);
  expect(count(frame, { x: 90, y: 212, w: 500, h: 40 }, (p) => brightness(p) > 200), `${where}: disclosure text`).toBeGreaterThan(300);
  const edge = at(frame, 67, 305);
  expect(edge[2], `${where}: plate edge is violet`).toBeGreaterThan(edge[1] + 60);
  expect(brightness(at(frame, 90, 284)), `${where}: plate`).toBeGreaterThan(220);
  expect(count(frame, { x: 170, y: 296, w: 240, h: 18 }, (p) => brightness(p) < 160), `${where}: badge text`).toBeGreaterThan(40);
  expect(brightness(at(frame, 76, 1426)), `${where}: caption box`).toBeLessThan(90);
  expect(count(frame, { x: 100, y: 1340, w: 840, h: 170 }, (p) => brightness(p) > 200), `${where}: caption text`).toBeGreaterThan(1000);
}

const page = (id: string, extra: Partial<VideoScene> = {}): VideoScene => ({ id, durationMs: 1000, background: 'wash', headline: 'Monday Map', caption: 'Plan meals and errands together.', ...extra });

describe('presenter clips in the local renderer', () => {
  it.skipIf(skip)(
    title('draws the clip under the disclosure, the name plate and the caption on the first, middle and last frame of the presenter scene'),
    async () => {
      const spec: VideoSpec = {
        disclosure: { label: 'Ad for Monday Map • AI presenter' },
        presenter: { name: 'Nora', badge: 'FICTIONAL AI HOST' },
        crossfadeMs: 300,
        scenes: [page('intro'), { id: 'hook', durationMs: 2000, caption: 'What needs to happen before Thursday dinner?', video: { mp4: clips.long! } }, page('offer', { background: 'dark' })],
      };
      const output = await renderVideo(spec, { workDir });
      expect(output.inputHash).toBe(videoInputHash(spec));
      expect(output.warnings).toEqual([]);
      expect(probeVideo(output.mp4).video).toMatchObject({ width: W, height: H, fps: 30, frameCount: 120 });

      const hook = sceneTimeline(spec).scenes[1]!;
      expect([hook.startFrame, hook.frames]).toEqual([30, 60]);
      const first = 30; // still fading in over the intro: the labels and the caption are not
      const middle = 60;
      const last = 89;
      const frames = await decodeFrames(output.mp4, [first, middle, last]);
      for (const [n, frame] of frames) expectLabelsAndCaption(frame, `frame ${n}`);

      // The clip itself, away from the labels: light green, with the bar where the clip had it.
      for (const n of [middle, last]) expect(isClipGreen(at(frames.get(n)!, 1000, 1000)), `frame ${n}: clip`).toBe(true);
      // Clip second 1.00: bar centred at 1.5 × (300 + 20) = 480 px; second 1.97: at 1.5 × (590 + 20) = 915 px.
      expect(isWhite(at(frames.get(middle)!, 480, 700))).toBe(true);
      expect(isClipGreen(at(frames.get(last)!, 480, 700))).toBe(true);
      expect(isWhite(at(frames.get(last)!, 915, 700))).toBe(true);
      // The first frame is mostly the intro still (the clip fades in), under labels at full strength.
      expect(isClipGreen(at(frames.get(first)!, 1000, 1000))).toBe(false);

      // Nothing left behind.
      expect(readdirSync(workDir)).toEqual([]);
      const leftovers = childFfmpegPids();
      if (leftovers !== null) expect(leftovers).toEqual([]);
    },
    120_000,
  );

  it.skipIf(skip)(
    title('holds a clip shorter than its scene on its last frame, with a warning'),
    async () => {
      const spec: VideoSpec = {
        disclosure: { label: 'Ad for Monday Map • AI presenter' },
        presenter: { name: 'Nora', badge: 'FICTIONAL AI HOST' },
        crossfadeMs: 0,
        scenes: [page('intro', { durationMs: 1500 }), { id: 'cta', durationMs: 2000, caption: 'Preview Monday Map, link in the post.', video: { mp4: clips.short! } }],
      };
      const output = await renderVideo(spec, { workDir });
      expect(output.warnings).toEqual(['The presenter clip of scene 2 (cta) is 1.00 s long, shorter than the scene (2.00 s): its last frame is held for 1.00 s.']);

      // The scene starts at frame 45; the one-second clip has 30 frames (45 to 74), then holds.
      const frames = await decodeFrames(output.mp4, [60, 74, 90, 104]);
      const bar = (n: number, x: number) => isWhite(at(frames.get(n)!, x, 700));
      // Clip second 0.50: bar at 1.5 × (150 + 20) = 255 px; second 0.97 (its last frame): 465 px.
      expect(bar(60, 255)).toBe(true);
      expect(bar(74, 255)).toBe(false);
      for (const n of [74, 90, 104]) expect(bar(n, 465), `frame ${n}`).toBe(true);
      // Held: the picture under the labels does not change.
      let largest = 0;
      for (let y = 400; y < 1300; y += 7) {
        for (let x = 0; x < W; x += 5) {
          const a = at(frames.get(74)!, x, y);
          for (const n of [90, 104]) {
            const b = at(frames.get(n)!, x, y);
            largest = Math.max(largest, ...a.map((c, i) => Math.abs(c - b[i]!)));
          }
        }
      }
      expect(largest).toBeLessThanOrEqual(8);
      for (const n of [74, 104]) expectLabelsAndCaption(frames.get(n)!, `frame ${n}`);
    },
    120_000,
  );

  it.skipIf(skip)(
    title('runs one clip decoder at a time, cancels cleanly mid-clip, and leaves no process or file'),
    async () => {
      const spec: VideoSpec = {
        disclosure: { label: 'Ad for Monday Map • AI presenter' },
        presenter: { name: 'Nora' },
        crossfadeMs: 300,
        scenes: [
          { id: 'hook', durationMs: 1000, caption: 'First line.', video: { mp4: clips.long! } },
          { id: 'cta', durationMs: 1000, caption: 'Second line.', video: { mp4: clips.short! } },
          page('offer'),
        ],
      };
      // FFmpeg processes of this test process, sampled every few milliseconds while it renders.
      const seen: number[] = [];
      const sample = () => seen.push(childFfmpegPids()?.length ?? -1);
      const timer = setInterval(sample, 5);
      const output = await renderVideo(spec, { workDir, onProgress: sample }).finally(() => clearInterval(timer));
      if (!seen.includes(-1)) {
        // The encoder and one decoder at a time: the first clip's decoder ends before the second starts.
        expect(Math.max(...seen)).toBe(2);
      }
      // The one-second clip covers its one-second scene; it holds only under the fade into the offer.
      expect(output.warnings).toEqual([]);
      // Frame 29 ends the first clip (its second 0.97: bar at 465 px); frame 33 fades into the second.
      const frames = await decodeFrames(output.mp4, [29, 33]);
      expect(isWhite(at(frames.get(29)!, 465, 700))).toBe(true);
      expectLabelsAndCaption(frames.get(33)!, 'frame 33');

      // Stopped while a clip is being decoded: no FFmpeg, no worker, no files.
      const controller = new AbortController();
      const pending = renderVideo(spec, {
        workDir,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.frame >= 10) controller.abort();
        },
      });
      await expect(pending).rejects.toMatchObject({ code: 'aborted' });
      expect(readdirSync(workDir)).toEqual([]);
      const leftovers = childFfmpegPids();
      if (leftovers !== null) expect(leftovers).toEqual([]);
    },
    120_000,
  );

  it.skipIf(skip)(
    title('takes the thumbnail from the presenter shot, and a still of that scene shows the same frame'),
    async () => {
      const spec: VideoSpec = {
        disclosure: { label: 'Ad for Monday Map • AI presenter' },
        presenter: { name: 'Nora', badge: 'Your guide' },
        thumbnailScene: 1,
        scenes: [page('intro'), { id: 'hook', durationMs: 2500, caption: 'What needs to happen before Thursday dinner?', video: { mp4: clips.long! } }],
      };
      const [output, still] = await Promise.all([renderVideo(spec, { workDir }), renderStill(spec, 1)]);
      expect(readImageSize(output.thumbnailPng)).toEqual({ kind: 'png', width: W, height: H });
      expect(still.equals(output.thumbnailPng)).toBe(true);
      // Without FFmpeg a still shows the scene's plain background in the clip's place, labels and all.
      const fallback = await renderStill(spec, 1, { ffmpegPath: path.join(scratch, 'no-such-ffmpeg') });
      expect(readImageSize(fallback)).toEqual({ kind: 'png', width: W, height: H });
      expect(fallback.equals(still)).toBe(false);
    },
    120_000,
  );

  it.skipIf(skip)(
    title('puts the clip sound or a voice line on the soundtrack at its scene, and silence elsewhere'),
    async () => {
      const voice = await decodeClipAudio(clips.long!, { workDir });
      expect(voice).not.toBeNull();
      const info = wavInfo(voice!);
      expect(info).toMatchObject({ sampleRate: 48_000, channels: 2, bitsPerSample: 16 });
      expect(Math.abs(info.durationMs - 3000)).toBeLessThan(30);
      expect(await decodeClipAudio(clips.silent!, { workDir })).toBeNull();

      const scenes: VideoScene[] = [page('intro'), { id: 'hook', durationMs: 2000, caption: 'What needs to happen before Thursday dinner?', video: { mp4: clips.long! } }, page('offer')];
      const timeline = sceneTimeline({ scenes });
      const hook = timeline.scenes[1]!;
      const soundtrack = buildSoundtrack({ totalMs: timeline.totalMs, segments: [{ startMs: hook.startMs, maxMs: hook.endMs - hook.startMs, wav: voice!, label: 'scene hook' }] });
      expect(soundtrack.warnings).toHaveLength(1);
      expect(soundtrack.warnings[0]).toMatch(/^The sound of scene hook is 3\.0\d s long, but its scene ends after 2\.00 s: its last 1\.0\d s were cut\.$/);
      const spec: VideoSpec = { disclosure: { label: 'Ad for Monday Map • AI presenter' }, presenter: { name: 'Nora' }, crossfadeMs: 0, scenes, audio: { wav: soundtrack.wav, sha256: soundtrack.sha256 } };
      const output = await renderVideo(spec, { workDir });
      expect(output.inputHash).not.toBe(videoInputHash({ ...spec, audio: undefined }));
      const probe = probeVideo(output.mp4);
      expect(probe.audio).toMatchObject({ codec: 'aac', sampleRate: 48_000, channels: 2 });
      expect(Math.abs(probe.audio!.durationMs - probe.video!.durationMs)).toBeLessThanOrEqual(25);

      // Decode the encoded sound and measure it a second at a time (AAC adds about 21 ms in front).
      const file = path.join(scratch, 'sound.mp4');
      writeFileSync(file, output.mp4);
      const { stdout } = await execFileAsync(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      });
      rmSync(file, { force: true });
      const pcm = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2));
      const rms = (fromMs: number, toMs: number): number => {
        let sum = 0;
        const from = fromMs * 48;
        const to = toMs * 48;
        for (let i = from; i < to; i++) sum += pcm[i]! ** 2;
        return Math.sqrt(sum / (to - from));
      };
      expect(rms(50, 950)).toBeLessThan(30);
      expect(rms(1100, 2900)).toBeGreaterThan(1000);
      expect(rms(3100, 3950)).toBeLessThan(30);
    },
    120_000,
  );

  it.skipIf(skip)(
    title('extracts stills at 10, 50 and 90 % of a clip for the continuity review'),
    async () => {
      const stills = await extractClipStills(clips.long!, { workDir });
      // 90 frames at 30 fps: the last frame starts at 2.966 s.
      expect(stills.map((s) => s.atMs)).toEqual([296, 1483, 2669]);
      for (const still of stills) expect(readImageSize(still.png)).toEqual({ kind: 'png', width: 720, height: 1280 });
      expect(stills[0]!.png.equals(stills[2]!.png)).toBe(false);
      await expect(extractClipStills(clips.long!, { at: [1.5] })).rejects.toThrow(RangeError);
      expect(readdirSync(workDir)).toEqual([]);
    },
    60_000,
  );
});
