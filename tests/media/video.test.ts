import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { afterAll, describe, expect, it } from 'vitest';
import type { StoryboardScene } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import {
  DEFAULT_BRAND,
  detectFfmpeg,
  MediaError,
  probeVideo,
  readImageSize,
  renderStill,
  renderVideo,
  sniffFile,
  specFromStoryboard,
  videoInputHash,
  type VideoSpec,
} from '@/server/media';
import { childFfmpegPids, pagePng, sampleMp4 } from './helpers';

const execFileAsync = promisify(execFile);
const ffmpeg = await detectFfmpeg();
if (!ffmpeg.ok) {
  console.warn(`[tests/media] FFmpeg is not usable here (${ffmpeg.error}). The render tests are skipped; everything else still runs.`);
}
const needsFfmpeg = `needs FFmpeg${ffmpeg.ok ? '' : ' (skipped: FFmpeg not found)'}`;

/** A private parent for render directories, so "no temp files left" can be checked exactly. */
const workDir = mkdtempSync(path.join(os.tmpdir(), 'media-test-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const page = pagePng(850, 600);
const DISCLOSURE = 'Ad for Monday Map • AI presenter';

function shortSpec(): VideoSpec {
  return {
    disclosure: { label: DISCLOSURE },
    presenter: { name: 'Nora', badge: 'Fictional AI host' },
    crossfadeMs: 200,
    scenes: [
      {
        id: 'hook',
        durationMs: 800,
        images: [{ png: page, highlight: { x: 0.1, y: 0.2, w: 0.5, h: 0.2, label: 'Thursday' }, handwriting: [{ text: 'Tacos', x: 0.15, y: 0.34 }] }],
        caption: 'What needs to happen before Thursday dinner?',
        motion: 'zoom-in',
      },
      { id: 'point', durationMs: 800, background: 'wash', eyebrow: 'Worked example', headline: 'Put dinner on the calendar first', body: 'Then put the grocery run one day earlier.', caption: 'Put dinner on the calendar first.' },
      { id: 'offer', durationMs: 800, background: 'dark', headline: 'Monday Map', badge: '$12', cta: 'Preview Monday Map', caption: 'Preview Monday Map → see the full planner ✨', motion: 'zoom-out' },
    ],
  };
}

async function pixel(png: Buffer, x: number, y: number): Promise<[number, number, number]> {
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const g = canvas.getContext('2d');
  g.drawImage(image, 0, 0);
  const data = g.getImageData(x, y, 1, 1).data;
  return [data[0]!, data[1]!, data[2]!];
}

const brightness = ([r, g, b]: [number, number, number]): number => (r + g + b) / 3;

describe('video spec', () => {
  it('requires a disclosure label and names the field that is wrong', () => {
    const noLabel = { ...shortSpec(), disclosure: { label: '  ' } };
    expect(() => videoInputHash(noLabel)).toThrow(ValidationError);
    expect(() => videoInputHash(noLabel)).toThrow(/disclosure\.label is required/);
    expect(() => videoInputHash({ ...shortSpec(), scenes: [] })).toThrow(/needs at least one scene/);
    expect(() => videoInputHash({ ...shortSpec(), brand: { violet: 'purple' } })).toThrow(/brand\.violet must be a color like #4F3DB8/);
    expect(() => videoInputHash({ ...shortSpec(), scenes: [{ durationMs: 500 }, { durationMs: 100 }] })).toThrow(/scenes\.1\.durationMs/);
    expect(() => videoInputHash({ ...shortSpec(), scenes: [{ durationMs: 400 }] })).toThrow(/0\.4 seconds long\. It must be between 1 and 180 seconds/);
    expect(() => videoInputHash({ ...shortSpec(), thumbnailScene: 7 })).toThrow(/thumbnailScene is 7/);
    const notAnImage = shortSpec();
    notAnImage.scenes[0]!.images = [{ png: Buffer.from('plain text, not an image') }];
    expect(() => videoInputHash(notAnImage)).toThrow(MediaError);
    expect(() => videoInputHash(notAnImage)).toThrow(/Image 1 of scene 1 is not a PNG, JPEG or WebP image/);
  });

  it('gives equal specs equal hashes and different specs different hashes', () => {
    const base = videoInputHash(shortSpec());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(videoInputHash(shortSpec())).toBe(base);
    // Defaults written out explicitly are the same spec.
    const explicit = shortSpec();
    explicit.brand = { ink: DEFAULT_BRAND.ink };
    explicit.scenes[0]!.background = 'light';
    explicit.thumbnailScene = 0;
    expect(videoInputHash(explicit)).toBe(base);

    const caption = shortSpec();
    caption.scenes[1]!.caption = 'Put dinner on the calendar second.';
    const label = { ...shortSpec(), disclosure: { label: 'Ad for Monday Map' } };
    const image = shortSpec();
    image.scenes[0]!.images = [{ png: pagePng(850, 601) }];
    const hashes = [caption, label, image].map((s) => videoInputHash(s));
    expect(new Set([base, ...hashes]).size).toBe(4);
  });
});

describe('specFromStoryboard', () => {
  const crop = { x: 0.07, y: 0.15, w: 0.86, h: 0.48 };
  const storyboard: StoryboardScene[] = [
    { id: 's1', startMs: 0, endMs: 3000, onScreen: 'Cropped sample of the planner.', line: 'What needs to happen before Thursday dinner?', visual: { kind: 'sample_page', assetId: 'ast_page4', page: 4, crop, zoom: 'in' }, claimIds: [] },
    {
      id: 's2',
      startMs: 3000,
      endMs: 8000,
      onScreen: 'Highlight Thursday in the dinner column.',
      line: 'Put dinner on the calendar first.',
      visual: { kind: 'sample_page', assetId: 'ast_page4', crop, highlight: { x: 0.25, y: 0.5, w: 0.3, h: 0.1, label: 'Thursday' }, handwriting: [{ text: 'Tacos', x: 0.28, y: 0.58 }] },
      claimIds: ['clm_1'],
    },
    { id: 's3', startMs: 8000, endMs: 9500, onScreen: 'Host card', line: 'Here is how the page works.', visual: { kind: 'presenter_card' }, claimIds: [] },
    { id: 's4', startMs: 9500, endMs: 14000, onScreen: 'Offer', line: 'Preview Monday Map and see the full $12 planner.', visual: { kind: 'offer_card', zoom: 'none' }, claimIds: [], showsPrice: true },
    { id: 's5', startMs: 14000, endMs: 16000, onScreen: 'Offer without price', line: 'Preview Monday Map.', visual: { kind: 'offer_card', zoom: 'out' }, claimIds: [] },
    { id: 's6', startMs: 16000, endMs: 18000, onScreen: 'Title', line: 'Plan meals and errands together.', visual: { kind: 'title_card' }, claimIds: [] },
  ];
  const extras = {
    disclosureLabel: DISCLOSURE,
    productName: 'Monday Map',
    presenter: { name: 'Nora', badge: 'Fictional AI host' },
    images: { ast_page4: page },
    offer: { priceLabel: '$12', ctaLabel: 'Preview Monday Map' },
  };

  it('maps every scene kind, keeps timing, and passes crops and marks through', () => {
    const spec = specFromStoryboard(storyboard, extras);
    expect(spec.disclosure).toEqual({ label: DISCLOSURE });
    expect(spec.presenter).toEqual({ name: 'Nora', badge: 'Fictional AI host' });
    expect(spec.scenes.map((s) => [s.id, s.durationMs, s.motion, s.caption])).toEqual([
      ['s1', 3000, 'zoom-in', 'What needs to happen before Thursday dinner?'],
      ['s2', 5000, 'none', 'Put dinner on the calendar first.'],
      ['s3', 1500, 'none', 'Here is how the page works.'],
      ['s4', 4500, 'none', 'Preview Monday Map and see the full $12 planner.'],
      ['s5', 2000, 'zoom-out', 'Preview Monday Map.'],
      ['s6', 2000, 'none', 'Plan meals and errands together.'],
    ]);
    expect(spec.scenes[0]!.images).toEqual([{ png: page, card: true, crop }]);
    expect(spec.scenes[1]!.images![0]).toMatchObject({ crop, highlight: { label: 'Thursday' }, handwriting: [{ text: 'Tacos', x: 0.28, y: 0.58 }] });
    expect(spec.scenes[2]).toMatchObject({ eyebrow: 'Fictional AI host', headline: 'Nora' });
    expect(spec.scenes[5]).toMatchObject({ headline: 'Monday Map', background: 'dark' });
    // The result is a valid spec.
    expect(videoInputHash(spec)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('shows the price only on scenes marked as stating it', () => {
    const spec = specFromStoryboard(storyboard, extras);
    expect(spec.scenes[3]).toMatchObject({ headline: 'Monday Map', badge: '$12', cta: 'Preview Monday Map' });
    expect(spec.scenes[4]!.badge).toBeUndefined();
    expect(spec.scenes[4]!.cta).toBe('Preview Monday Map');
    // No price label supplied (price copy suppressed): no badge anywhere.
    const suppressed = specFromStoryboard(storyboard, { ...extras, offer: { ctaLabel: 'Preview Monday Map' } });
    expect(suppressed.scenes.some((s) => s.badge !== undefined)).toBe(false);
  });

  it('refuses a missing sample image unless a placeholder was asked for', () => {
    expect(() => specFromStoryboard(storyboard, { ...extras, images: {} })).toThrow(/Scene 1 needs the image for asset ast_page4/);
    expect(() => specFromStoryboard(storyboard, { ...extras, images: new Map() })).toThrow(ValidationError);
    const preview = specFromStoryboard(storyboard, { ...extras, images: undefined, missingImages: 'placeholder' });
    expect(preview.scenes[0]).toMatchObject({ eyebrow: 'Sample page', body: 'Cropped sample of the planner.', background: 'wash' });
    expect(preview.scenes[0]!.images).toBeUndefined();
    expect(() => specFromStoryboard([], extras)).toThrow(/no scenes/);
    expect(() => specFromStoryboard([{ ...storyboard[0]!, endMs: 0 }], extras)).toThrow(/ends before it starts/);
    // An inherited property name is not an asset.
    expect(() => specFromStoryboard([{ ...storyboard[0]!, visual: { kind: 'sample_page', assetId: 'constructor' } }], extras)).toThrow(/asset constructor/);
  });
});

describe('renderStill (no FFmpeg involved)', () => {
  it('draws a scene as a 1080x1920 PNG with the disclosure label and name plate on it', async () => {
    const png = await renderStill(shortSpec(), 0);
    expect(readImageSize(png)).toEqual({ kind: 'png', width: 1080, height: 1920 });
    // Inside the disclosure pill (top-left of the safe area) the frame is dark ink…
    expect(brightness(await pixel(png, 78, 232))).toBeLessThan(90);
    // …and just above it the light background shows.
    expect(brightness(await pixel(png, 78, 180))).toBeGreaterThan(220);
    // The presenter plate sits under the pill: white, with a violet edge.
    expect(brightness(await pixel(png, 200, 305))).toBeGreaterThan(200);
    const edge = await pixel(png, 67, 305);
    expect(edge[2]).toBeGreaterThan(edge[1] + 60);

    // The same pill is on a dark scene too, and each scene looks different.
    const offer = await renderStill(shortSpec(), 2);
    expect(brightness(await pixel(offer, 78, 232))).toBeLessThan(90);
    expect(createHash('sha256').update(offer).digest('hex')).not.toBe(createHash('sha256').update(png).digest('hex'));

    const noPlate = await renderStill({ ...shortSpec(), presenter: undefined }, 0);
    expect(brightness(await pixel(noPlate, 200, 305))).toBeGreaterThan(200);
    expect(noPlate.equals(png)).toBe(false);
  });

  it('is repeatable, scales down on request and rejects a bad scene index', async () => {
    const [a, b] = await Promise.all([renderStill(shortSpec(), 1), renderStill(shortSpec(), 1)]);
    expect(a.equals(b)).toBe(true);
    const small = await renderStill(shortSpec(), 1, { width: 360 });
    expect(readImageSize(small)).toEqual({ kind: 'png', width: 360, height: 640 });
    await expect(renderStill(shortSpec(), 3)).rejects.toThrow(RangeError);
    await expect(renderStill({ ...shortSpec(), disclosure: { label: '' } }, 0)).rejects.toThrow(ValidationError);
  });
});

describe('probeVideo and detectFfmpeg (no FFmpeg involved)', () => {
  it('reads container facts from the bundled clip', () => {
    const probe = probeVideo(sampleMp4());
    expect(probe.container).toMatchObject({ brand: 'isom', moovBeforeMdat: true, hasEditList: false });
    expect(probe.video).toMatchObject({ codec: 'h264', profile: 'High', level: '4.0', pixelFormat: 'yuv420p', width: 1080, height: 1920, fps: 30, frameCount: 90, hasBFrames: false });
    expect(probe.audio).toMatchObject({ codec: 'aac', sampleRate: 48000, channels: 2 });
    expect(probe.durationMs).toBeGreaterThanOrEqual(3000);
    expect(probe.durationMs).toBeLessThan(3100);
  });

  it('refuses bytes that are not an MP4', () => {
    expect(() => probeVideo(Buffer.from('not a video at all'))).toThrow(MediaError);
    expect(() => probeVideo(sampleMp4().subarray(0, 20))).toThrow(/not an MP4/);
    expect(() => probeVideo(new Uint8Array(0))).toThrow(MediaError);
  });

  it('reports a missing FFmpeg in words the owner can act on', async () => {
    const missing = await detectFfmpeg(path.join(workDir, 'no-such-ffmpeg'));
    expect(missing).toMatchObject({ ok: false, version: null, hasLibx264: false, hasAac: false });
    expect(missing.error).toMatch(/FFmpeg was not found at ".*no-such-ffmpeg"\. Install FFmpeg or set FFMPEG_PATH\./);
    await expect(renderVideo(shortSpec(), { ffmpegPath: path.join(workDir, 'no-such-ffmpeg') })).rejects.toMatchObject({ code: 'ffmpeg_unavailable' });
  });
});

describe.skipIf(process.platform === 'win32')('renderVideo with an encoder that fails (stand-in scripts, no FFmpeg involved)', () => {
  // Shell scripts that answer the capability questions like FFmpeg and then misbehave.
  const binDir = mkdtempSync(path.join(os.tmpdir(), 'media-test-bin-'));
  afterAll(() => rmSync(binDir, { recursive: true, force: true }));
  const script = (name: string, body: string): string => {
    const file = path.join(binDir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const answers = [
    'case "$*" in',
    '  *-version*) echo "ffmpeg version 9.9-standin"; exit 0;;',
    '  *-encoders*) echo " V....D libx264              H.264"; echo " A....D aac                  AAC"; exit 0;;',
    'esac',
  ].join('\n');
  const brief: VideoSpec = { disclosure: { label: DISCLOSURE }, crossfadeMs: 0, scenes: [{ durationMs: 1000, headline: 'Monday Map', caption: 'Plan meals and errands together.' }] };

  it('says which encoders a build lacks', async () => {
    const noVideoEncoder = script('ffmpeg-no-x264', 'case "$*" in *-version*) echo "ffmpeg version 9.9-standin";; *-encoders*) echo " A....D aac                  AAC";; esac');
    const info = await detectFfmpeg(noVideoEncoder);
    expect(info).toMatchObject({ ok: false, version: '9.9-standin', hasLibx264: false, hasAac: true });
    expect(info.error).toBe('This FFmpeg build (9.9-standin) has no H.264 (libx264) encoder. Install a full FFmpeg build.');
    await expect(renderVideo(brief, { ffmpegPath: noVideoEncoder, workDir })).rejects.toMatchObject({ code: 'ffmpeg_unavailable' });
  });

  it('turns an encoder failure into a typed error and cleans up', async () => {
    // One reads every frame and then fails (a full disk); the other quits before reading anything.
    const failsLate = script('ffmpeg-fails-late', `${answers}\ncat > /dev/null\necho "No space left on device" >&2\nexit 1`);
    const quitsEarly = script('ffmpeg-quits-early', `${answers}\necho "Unrecognized option" >&2\nexit 3`);
    for (const [bin, clue] of [
      [failsLate, 'No space left on device'],
      [quitsEarly, 'Unrecognized option'],
    ] as const) {
      const started = performance.now();
      const error = await renderVideo(brief, { ffmpegPath: bin, workDir }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, bin).toBeInstanceOf(MediaError);
      expect((error as MediaError).code).toBe('render_failed');
      expect((error as MediaError).message).toBe('FFmpeg stopped with an error while encoding the video.');
      expect(String((error as MediaError).detail?.detail)).toContain(clue);
      expect(performance.now() - started).toBeLessThan(20_000);
      expect(readdirSync(workDir)).toEqual([]);
    }
  }, 60_000);
});

describe(`renderVideo: ${needsFfmpeg}`, () => {
  it.skipIf(!ffmpeg.ok)(
    'cancelling mid-render stops FFmpeg and the worker and leaves no files',
    async () => {
      const long: VideoSpec = { ...shortSpec(), scenes: Array.from({ length: 4 }, (_, i) => ({ ...shortSpec().scenes[i % 3]!, id: `long-${i}`, durationMs: 5000 })) };
      const controller = new AbortController();
      let framesSeen = 0;
      const started = performance.now();
      const pending = renderVideo(long, {
        workDir,
        signal: controller.signal,
        onProgress: (progress) => {
          framesSeen = progress.frame;
          // FFmpeg is running and has frames by now: cancel in the middle of the work.
          controller.abort();
        },
      });
      await expect(pending).rejects.toMatchObject({ code: 'aborted' });
      const elapsed = performance.now() - started;
      expect(framesSeen).toBeGreaterThan(0);
      expect(framesSeen).toBeLessThan(600);
      expect(elapsed).toBeLessThan(15_000);
      expect(readdirSync(workDir)).toEqual([]);
      const leftovers = childFfmpegPids();
      if (leftovers !== null) expect(leftovers).toEqual([]);

      // Cancelled before it starts, and stopped at a time limit: same guarantees.
      const already = new AbortController();
      already.abort();
      await expect(renderVideo(long, { workDir, signal: already.signal })).rejects.toMatchObject({ code: 'aborted' });
      await expect(renderVideo(long, { workDir, timeoutMs: 1 })).rejects.toMatchObject({ code: 'timeout' });
      expect(readdirSync(workDir)).toEqual([]);
      const after = childFfmpegPids();
      if (after !== null) expect(after).toEqual([]);
    },
    60_000,
  );

  it.skipIf(!ffmpeg.ok)(
    'renders a short clip with the container facts the platforms require',
    async () => {
      const spec = shortSpec();
      const progress: number[] = [];
      let ticks = 0;
      const heartbeat = setInterval(() => ticks++, 10);
      const started = performance.now();
      const output = await renderVideo(spec, { workDir, onProgress: (p) => progress.push(p.ratio) });
      const elapsed = performance.now() - started;
      clearInterval(heartbeat);

      // The caller's event loop kept turning while frames were drawn in the worker.
      expect(ticks).toBeGreaterThan(elapsed / 10 / 3);
      expect(progress.length).toBeGreaterThan(3);
      expect(progress[progress.length - 1]).toBe(1);
      expect([...progress].sort((a, b) => a - b)).toEqual(progress);

      // Container facts, read without ffprobe.
      expect(sniffFile(output.mp4).kind).toBe('mp4');
      const probe = probeVideo(output.mp4);
      expect(probe.container).toMatchObject({ brand: 'isom', moovBeforeMdat: true, hasEditList: false });
      expect(probe.video).toMatchObject({
        codec: 'h264',
        profile: 'High',
        level: '4.0',
        pixelFormat: 'yuv420p',
        width: 1080,
        height: 1920,
        fps: 30,
        frameCount: 72,
        constantFrameRate: true,
        hasBFrames: false,
        keyframeCount: 2,
        maxKeyframeInterval: 60,
        color: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'tv' },
      });
      expect(probe.audio).toMatchObject({ codec: 'aac', sampleRate: 48000, channels: 2 });
      // 2.4 s of frames; the audio encoder's start-up delay (21 ms) is not trimmed without an edit list.
      expect(probe.durationMs).toBeGreaterThanOrEqual(2400);
      expect(probe.durationMs).toBeLessThanOrEqual(2460);
      expect(Math.abs(probe.audio!.durationMs - probe.video!.durationMs)).toBeLessThanOrEqual(25);

      // What the renderer reports about its own output.
      expect(output).toMatchObject({ width: 1080, height: 1920, fps: 30, durationMs: probe.durationMs, ffmpegVersion: ffmpeg.version });
      expect(output.inputHash).toBe(videoInputHash(spec));
      expect(output.outputSha256).toBe(createHash('sha256').update(output.mp4).digest('hex'));
      expect(output.mp4.length).toBeGreaterThan(20_000);
      expect(output.mp4.length).toBeLessThan(3_000_000);
      expect(readImageSize(output.thumbnailPng)).toEqual({ kind: 'png', width: 1080, height: 1920 });
      expect(brightness(await pixel(output.thumbnailPng, 78, 232))).toBeLessThan(90);

      // Captions follow the scene boundaries; the arrow is written out, the emoji is reported.
      expect(output.captionsSrt.split('\n\n')[1]).toBe('2\n00:00:00,800 --> 00:00:01,560\nPut dinner on the calendar\nfirst.');
      expect(output.captionsVtt.startsWith('WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.760\n')).toBe(true);
      expect(output.warnings).toEqual([
        'The video is shorter than 3 seconds. TikTok, Reels and Shorts do not accept clips that short.',
        '1 character is not in the video fonts and was left out: ✨',
      ]);

      // The disclosure label is on the very first frame of the encoded video.
      const check = path.join(workDir, 'check.mp4');
      writeFileSync(check, output.mp4);
      const { stdout } = await execFileAsync(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-i', check, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      }).finally(() => rmSync(check, { force: true }));
      expect(stdout.length).toBe(1080 * 1920 * 3);
      const at = (x: number, y: number): [number, number, number] => [stdout[(y * 1080 + x) * 3]!, stdout[(y * 1080 + x) * 3 + 1]!, stdout[(y * 1080 + x) * 3 + 2]!];
      expect(brightness(at(78, 232))).toBeLessThan(90);
      expect(brightness(at(78, 180))).toBeGreaterThan(215);

      // Nothing is left behind.
      expect(readdirSync(workDir)).toEqual([]);
      const leftovers = childFfmpegPids();
      if (leftovers !== null) expect(leftovers).toEqual([]);
    },
    120_000,
  );
});
