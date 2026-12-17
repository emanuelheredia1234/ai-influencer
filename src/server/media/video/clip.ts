/**
 * FFmpeg helpers for presenter clips (generated MP4s), outside the frame renderer:
 *
 * - `decodeClipAudio`: the clip's sound as a soundtrack segment (48 kHz stereo WAV);
 * - `extractClipStills`: frames at fractions of the clip as PNGs, for the continuity review;
 * - `decodeClipFrame`: one frame scaled and cropped like the renderer does, for stills.
 *
 * Each call writes the clip into its own temporary directory (MP4 indexes may sit at the end,
 * so a pipe will not do), reads it only as a local MP4 file, and removes the directory however
 * the call ends. A cancelled or timed-out call kills its FFmpeg process.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaError } from '../errors';
import { pcm16leToWav, SOUNDTRACK_FORMAT } from './audio';
import { detectFfmpeg } from './ffmpeg';
import { probeVideo, type VideoProbe } from './probe';

export interface ClipToolOptions {
  /** FFmpeg binary. Default: `FFMPEG_PATH`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  signal?: AbortSignal;
  /** Parent of the temporary directory. Default: the system temp directory. */
  workDir?: string;
  /** Default 60 seconds. */
  timeoutMs?: number;
}

/** Longest stretch of a clip's sound that is decoded (the longest scene). */
const MAX_AUDIO_MS = 60_000;
const MAX_STILL_BYTES = 64 * 1024 * 1024;

/** Input options every clip decode starts with: only the local file, read as MP4 whatever is inside it. */
const clipInput = (file: string): string[] => ['-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin', '-protocol_whitelist', 'file', '-f', 'mp4', '-i', file];

function probeClip(mp4: Uint8Array): VideoProbe {
  try {
    return probeVideo(mp4);
  } catch {
    throw new MediaError('unreadable', 'The presenter clip is not an MP4 video.');
  }
}

async function ffmpegFor(opts: ClipToolOptions): Promise<string> {
  const ffmpeg = await detectFfmpeg(opts.ffmpegPath);
  if (!ffmpeg.ok) throw new MediaError('ffmpeg_unavailable', ffmpeg.error ?? 'FFmpeg is not available, so presenter clips cannot be decoded on this server.');
  return ffmpeg.path;
}

async function withClipFile<T>(mp4: Uint8Array, opts: ClipToolOptions, task: (file: string) => Promise<T>): Promise<T> {
  if (opts.signal?.aborted) throw new MediaError('aborted', 'The clip work was cancelled.');
  const dir = await mkdtemp(path.join(opts.workDir ?? os.tmpdir(), 'studio-clip-'));
  try {
    const file = path.join(dir, 'clip.mp4');
    await writeFile(file, mp4);
    return await task(file);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

/** Run FFmpeg and collect stdout. Failures become MediaErrors; the process never outlives the call. */
function runFfmpeg(bin: string, args: string[], opts: ClipToolOptions & { maxBytes: number; what: string }): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: 'buffer', maxBuffer: opts.maxBytes, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, ...(opts.signal ? { signal: opts.signal } : {}) },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        const detail = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim().split('\n').slice(-4).join(' | ') : '';
        if (e.name === 'AbortError' || opts.signal?.aborted) reject(new MediaError('aborted', 'The clip work was cancelled.'));
        else if (e.code === 'ENOENT') reject(new MediaError('ffmpeg_unavailable', `FFmpeg was not found at "${bin}". Install FFmpeg or set FFMPEG_PATH.`));
        else if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new MediaError('too_large', `${opts.what} is larger than expected.`));
        else if (e.killed) reject(new MediaError('timeout', `${opts.what} took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
        else reject(new MediaError('render_failed', `${opts.what} could not be decoded.`, { detail: detail.slice(0, 500) }));
      },
    );
  });
}

/**
 * The clip's sound as a soundtrack segment: a 16-bit PCM WAV, 48 kHz stereo, aligned to the
 * clip's time zero (a late start is filled with silence), at most `maxMs` long (default 60 s).
 * Null when the clip has no audio track or no sound in it. Use it for a clip whose own sound is
 * the presenter's voice (lip sync from the prompt); an audio-driven clip uses the approved WAV.
 */
export async function decodeClipAudio(mp4: Uint8Array, opts: ClipToolOptions & { maxMs?: number } = {}): Promise<Uint8Array | null> {
  const probe = probeClip(mp4);
  if (!probe.audio) return null;
  const maxMs = Math.min(MAX_AUDIO_MS, Math.max(1, Math.round(opts.maxMs ?? MAX_AUDIO_MS)));
  const bin = await ffmpegFor(opts);
  const { sampleRate, channels } = SOUNDTRACK_FORMAT;
  const pcm = await withClipFile(mp4, opts, (file) =>
    runFfmpeg(
      bin,
      [
        ...clipInput(file),
        '-vn', '-sn', '-dn',
        '-af', `aresample=${sampleRate}:async=1:first_pts=0`,
        '-ac', String(channels),
        '-t', (maxMs / 1000).toFixed(3),
        '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
      ],
      { ...opts, maxBytes: Math.ceil((maxMs / 1000) * sampleRate * channels * 2) + 65_536, what: "The presenter clip's sound" },
    ),
  );
  if (pcm.length < channels * 2) return null;
  return pcm16leToWav(pcm, { sampleRate, channels });
}

/** Where the clip's last frame starts, rounded down to the millisecond (seeking there still finds it). */
function lastFrameMs(probe: VideoProbe): number {
  const video = probe.video;
  if (!video || video.frameCount < 1 || video.fps <= 0) return Math.max(0, (video?.durationMs ?? probe.durationMs) - 50);
  return Math.floor(((video.frameCount - 1) * 1000) / video.fps);
}

/**
 * One frame of a clip at `atMs` (or its last frame, when the clip is shorter), scaled to fill
 * `width` × `height` and cropped evenly, as raw RGBA: what the renderer draws for that moment.
 * Null when no frame decodes there.
 */
export async function decodeClipFrame(
  mp4: Uint8Array,
  atMs: number,
  opts: ClipToolOptions & { width: number; height: number; matrix?: 'bt709' },
): Promise<Uint8Array | null> {
  const probe = probeClip(mp4);
  if (!probe.video) return null;
  const at = Math.max(0, Math.min(Math.floor(atMs), lastFrameMs(probe)));
  const bin = await ffmpegFor(opts);
  const frameBytes = opts.width * opts.height * 4;
  const rgba = await withClipFile(mp4, opts, (file) =>
    runFfmpeg(
      bin,
      [
        '-ss', (at / 1000).toFixed(3),
        ...clipInput(file),
        '-an', '-sn', '-dn',
        '-vf', `scale=${opts.width}:${opts.height}:force_original_aspect_ratio=increase:flags=bicubic${opts.matrix ? `:in_color_matrix=${opts.matrix}` : ''},crop=${opts.width}:${opts.height},format=rgba`,
        '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
      ],
      { ...opts, maxBytes: frameBytes + 65_536, what: 'A frame of the presenter clip' },
    ),
  );
  return rgba.length === frameBytes ? new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength) : null;
}

/**
 * Frames at fractions of the clip's length (default 10 %, 50 % and 90 %), as PNGs at the clip's
 * own size: the stills a reviewer compares with the approved references.
 */
export async function extractClipStills(mp4: Uint8Array, opts: ClipToolOptions & { at?: readonly number[] } = {}): Promise<{ atMs: number; png: Buffer }[]> {
  const probe = probeClip(mp4);
  if (!probe.video) throw new MediaError('unreadable', 'The presenter clip has no video track.');
  const fractions = opts.at ?? [0.1, 0.5, 0.9];
  if (fractions.length > 12 || fractions.some((f) => !Number.isFinite(f) || f < 0 || f > 1)) throw new RangeError('at must hold at most 12 fractions between 0 and 1.');
  const last = lastFrameMs(probe);
  const bin = await ffmpegFor(opts);
  return withClipFile(mp4, opts, async (file) => {
    const out: { atMs: number; png: Buffer }[] = [];
    for (const fraction of fractions) {
      const atMs = Math.floor(fraction * last);
      const png = await runFfmpeg(
        bin,
        ['-ss', (atMs / 1000).toFixed(3), ...clipInput(file), '-an', '-sn', '-dn', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-fflags', '+bitexact', '-flags:v', '+bitexact', 'pipe:1'],
        { ...opts, maxBytes: MAX_STILL_BYTES, what: 'A still of the presenter clip' },
      );
      if (png.length === 0) throw new MediaError('render_failed', `The presenter clip has no frame at ${(atMs / 1000).toFixed(2)} s.`);
      out.push({ atMs, png });
    }
    return out;
  });
}
