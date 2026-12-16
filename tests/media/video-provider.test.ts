import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValidationError } from '@/lib/errors';
import { detectFfmpeg, probeVideo, readImageSize, type VideoSpec } from '@/server/media';
import { describeVideoConnection, getVideoRenderer } from '@/server/providers/video';

const ffmpeg = await detectFfmpeg();
const MISSING = '/nonexistent/bin/ffmpeg';

const spec = (headline = 'Monday Map'): VideoSpec => ({
  disclosure: { label: 'Ad for Monday Map • AI presenter' },
  crossfadeMs: 0,
  scenes: [
    { id: 'a', durationMs: 500, background: 'dark', headline, caption: 'Plan meals and errands together.' },
    { id: 'b', durationMs: 500, background: 'wash', headline: 'Six pages', caption: 'A six-page printable planner.' },
  ],
});

describe('video renderer provider', () => {
  it('falls back to the simulator when FFmpeg is not usable', async () => {
    expect((await getVideoRenderer({ ffmpegPath: MISSING })).id).toBe('simulator');
    expect((await getVideoRenderer({ forceSimulator: true })).id).toBe('simulator');
    const status = await describeVideoConnection({ ffmpegPath: MISSING });
    expect(status).toMatchObject({ key: 'video', label: 'Simulator', mode: 'simulated', source: 'none' });
    expect(status.detail).toMatch(/FFmpeg was not found/);
    expect(status.action).toMatch(/Install FFmpeg/);
  });

  it('quotes the assumed cost per clip and says the number is modeled', async () => {
    const renderer = await getVideoRenderer({ forceSimulator: true });
    const quote = renderer.quote({ clipCount: 12, assumedClipCostMinor: 250 });
    expect(quote.estimateMaxMinor).toBe(3000);
    expect(quote.basis).toMatch(/^Modeled: 12 clips at the assumed cost per finished clip\./);
    expect(renderer.quote({ clipCount: 1, assumedClipCostMinor: 250 }).basis).toMatch(/^Modeled: 1 clip at/);
    expect(renderer.quote({ clipCount: 0, assumedClipCostMinor: 250 }).estimateMaxMinor).toBe(0);
    expect(() => renderer.quote({ clipCount: 1, assumedClipCostMinor: 2.5 })).toThrow(ValidationError);
    expect(() => renderer.quote({ clipCount: -1, assumedClipCostMinor: 250 })).toThrow(ValidationError);
  });

  it('simulates a render with a valid placeholder MP4, a real thumbnail and real captions', async () => {
    const renderer = await getVideoRenderer({ forceSimulator: true });
    const progress: number[] = [];
    const result = await renderer.render(spec(), { assumedClipCostMinor: 250, onProgress: (p) => progress.push(p.ratio) });
    expect(result).toMatchObject({ simulated: true, costBasis: 'modeled', actualCostMinor: 250, ffmpegVersion: 'simulator', width: 1080, height: 1920, fps: 30 });
    expect(progress).toEqual([1]);

    const probe = probeVideo(result.mp4);
    expect(probe.container).toMatchObject({ moovBeforeMdat: true, hasEditList: false });
    expect(probe.video).toMatchObject({ codec: 'h264', pixelFormat: 'yuv420p', width: 1080, height: 1920, fps: 30 });
    expect(probe.audio?.codec).toBe('aac');
    expect(result.durationMs).toBe(probe.durationMs);
    expect(result.outputSha256).toBe(createHash('sha256').update(result.mp4).digest('hex'));

    expect(readImageSize(result.thumbnailPng)).toEqual({ kind: 'png', width: 1080, height: 1920 });
    expect(result.captionsSrt).toContain('00:00:00,500 --> 00:00:00,960\nA six-page printable planner.');
    expect(result.captionsVtt.startsWith('WEBVTT')).toBe(true);
    expect(result.warnings.some((w) => w.startsWith('Simulated render'))).toBe(true);

    // The same spec gives the same file; a different spec gives a different render hash.
    const again = await renderer.render(spec(), { assumedClipCostMinor: 250 });
    const other = await renderer.render(spec('Monday Map, edition 2'), { assumedClipCostMinor: 300 });
    expect(again.outputSha256).toBe(result.outputSha256);
    expect(other.outputSha256).not.toBe(result.outputSha256);
    expect(other.inputHash).not.toBe(result.inputHash);
    expect(other.actualCostMinor).toBe(300);

    await expect(renderer.render(spec(), { assumedClipCostMinor: -1 })).rejects.toThrow(ValidationError);
    await expect(renderer.render({ ...spec(), disclosure: { label: '' } }, { assumedClipCostMinor: 250 })).rejects.toThrow(ValidationError);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(renderer.render(spec(), { assumedClipCostMinor: 250, signal: cancelled.signal })).rejects.toMatchObject({ code: 'aborted' });
  });

  it.skipIf(!ffmpeg.ok)(
    `renders with local FFmpeg and reports the assumed cost as modeled${ffmpeg.ok ? '' : ' (skipped: FFmpeg not found)'}`,
    async () => {
      const renderer = await getVideoRenderer();
      expect(renderer.id).toBe('local_ffmpeg');
      expect(renderer.quote({ clipCount: 12, assumedClipCostMinor: 250 })).toMatchObject({ estimateMaxMinor: 3000 });
      const result = await renderer.render(spec(), { assumedClipCostMinor: 250 });
      expect(result).toMatchObject({ simulated: false, costBasis: 'modeled', actualCostMinor: 250, ffmpegVersion: ffmpeg.version });
      expect(probeVideo(result.mp4).video).toMatchObject({ codec: 'h264', frameCount: 30, width: 1080, height: 1920 });

      const status = await describeVideoConnection();
      expect(status).toMatchObject({ key: 'video', label: 'Local FFmpeg', mode: 'live', source: 'environment' });
      expect(status.detail).toContain(String(ffmpeg.version));
    },
    120_000,
  );
});
