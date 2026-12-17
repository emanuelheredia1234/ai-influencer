/**
 * renderVideo and renderStill: the calling-thread side of the renderer.
 *
 * The frames are drawn in a worker thread (see ../workers/video-worker.ts), which also runs
 * FFmpeg: the encoder, and a decoder for each presenter clip while its scene is drawn. This
 * side validates the spec, owns the temporary directory (where the clips and the soundtrack are
 * written for FFmpeg), relays progress, and guarantees the ending: on success, failure, timeout
 * or cancellation every FFmpeg process is gone, the worker is gone and the temporary directory
 * is removed.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { toSrt, toVtt } from '../captions';
import { MediaError } from '../errors';
import { assertFontsPresent, FONT_FACES } from '../fonts';
import { fontsDir, workerFile } from '../paths';
import type { VideoWorkerData, VideoWorkerMessage } from '../workers/protocol';
import { crossfadeFrameCount, middleFrame, sceneTimings } from '../workers/timeline';
import { decodeClipFrame } from './clip';
import { buildEncodeArgs, detectFfmpeg } from './ffmpeg';
import { probeVideo } from './probe';
import { resolveVideoSpec, type ResolvedVideo, type VideoSpec } from './spec';

export interface RenderProgress {
  /** Frames handed to the encoder so far. */
  frame: number;
  totalFrames: number;
  /** 0..1 */
  ratio: number;
}

export interface RenderOptions {
  /** Cancels the render: FFmpeg and the worker are stopped and the call rejects with code `aborted`. */
  signal?: AbortSignal;
  onProgress?: (progress: RenderProgress) => void;
  /** FFmpeg binary. Default: `FFMPEG_PATH`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  /** Parent directory for the temporary render directory. Default: the system temp directory. */
  workDir?: string;
  /**
   * Hard limit for the render once it runs. Default: 2 minutes plus 20 times the clip length.
   * Time spent waiting behind another render is not counted; cancel through `signal` to give up
   * on a render that is still waiting.
   */
  timeoutMs?: number;
}

export interface RenderOutput {
  mp4: Buffer;
  /**
   * A frame from the middle of the thumbnail scene, straight from the canvas (exact colors),
   * with the labels and the caption on it; on a presenter scene, the clip's frame at that moment.
   */
  thumbnailPng: Buffer;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  /** sha256 over the spec, the images, the presenter clips, the soundtrack, the renderer version and the encode settings. */
  inputHash: string;
  /** sha256 of `mp4`. Depends on the FFmpeg build, so it can differ between machines. */
  outputSha256: string;
  captionsSrt: string;
  captionsVtt: string;
  ffmpegVersion: string;
  /**
   * Things the owner may want to know: characters that could not be drawn, a length no platform
   * accepts, a presenter clip shorter than its scene (its last frame held).
   */
  warnings: string[];
}

/** How long to wait for the worker to stop FFmpeg by itself before it is terminated. */
const STOP_GRACE_MS = 3000;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function workerPath(): string {
  const file = workerFile('video-worker');
  if (!existsSync(file)) {
    throw new Error(`Video worker file is missing: ${file}. Build it with "npx tsx src/server/media/workers/build.ts".`);
  }
  return file;
}

/** Copies of the caller's image bytes, each in its own buffer so they can be handed to the worker. */
function copyImages(images: Uint8Array[]): Uint8Array[] {
  return images.map((bytes) => new Uint8Array(bytes));
}

// One render at a time per process: a render uses about 700 MB between Node and FFmpeg.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Run `task` once every render queued before it has ended. A render that is cancelled while it
 * waits rejects at once with `aborted` and never starts; the renders behind it still wait
 * for the one actually running, not for the cancelled one.
 */
function inTurn<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
  const aborted = () => new MediaError('aborted', 'The render was cancelled.');
  let started = false;
  const turn = queue.then(() => {
    if (signal?.aborted) throw aborted();
    started = true;
    return task();
  });
  queue = turn.catch(() => undefined);
  if (!signal) return turn;
  return new Promise<T>((resolve, reject) => {
    // Once the task has started, runRender handles the signal itself (it stops FFmpeg first).
    const onAbort = () => {
      if (!started) reject(aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    turn.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Render a spec to an MP4 ready for TikTok, Reels and Shorts (see ENCODE in ./ffmpeg).
 *
 * Throws ValidationError for a bad spec and MediaError for everything else:
 * `ffmpeg_unavailable`, `render_failed` (also for a presenter clip that does not decode),
 * `timeout`, `aborted`, or `unreadable` / `too_large` for an image, a presenter clip or the
 * soundtrack that cannot be used.
 */
export async function renderVideo(input: VideoSpec, opts: RenderOptions = {}): Promise<RenderOutput> {
  const resolved = resolveVideoSpec(input);
  if (opts.signal?.aborted) throw new MediaError('aborted', 'The render was cancelled.');
  const ffmpeg = await detectFfmpeg(opts.ffmpegPath);
  if (!ffmpeg.ok || !ffmpeg.version) {
    throw new MediaError('ffmpeg_unavailable', ffmpeg.error ?? 'FFmpeg is not available, so videos cannot be rendered on this server.');
  }
  assertFontsPresent();
  const file = workerPath();
  return inTurn(opts.signal, () => runRender(resolved, { path: ffmpeg.path, version: ffmpeg.version as string }, file, opts));
}

async function runRender(resolved: ResolvedVideo, ffmpeg: { path: string; version: string }, file: string, opts: RenderOptions): Promise<RenderOutput> {
  const { spec } = resolved;
  const timeoutMs = opts.timeoutMs ?? 120_000 + resolved.totalMs * 20;
  const dir = await mkdtemp(path.join(opts.workDir ?? os.tmpdir(), 'studio-render-'));
  const outFile = path.join(dir, 'out.mp4');
  const cancel = new Int32Array(new SharedArrayBuffer(4));

  let worker: Worker | undefined;
  let ffmpegPid: number | undefined;
  /** Presenter clip decoders the worker started and has not yet seen exit. */
  const decoderPids = new Set<number>();
  try {
    // FFmpeg reads the clips and the soundtrack as files; the worker gets their paths only.
    const clipFiles: string[] = [];
    for (const [i, bytes] of resolved.clips.entries()) {
      const clipFile = path.join(dir, `clip-${i + 1}.mp4`);
      await writeFile(clipFile, bytes);
      clipFiles.push(clipFile);
    }
    let audioFile: string | undefined;
    if (resolved.audio) {
      audioFile = path.join(dir, 'soundtrack.wav');
      await writeFile(audioFile, resolved.audio);
    }
    const images = copyImages(resolved.images);
    const data: VideoWorkerData = {
      op: 'render',
      spec,
      images,
      fontsDir: fontsDir(),
      fonts: [...FONT_FACES],
      ffmpegPath: ffmpeg.path,
      ffmpegArgs: buildEncodeArgs({ width: spec.width, height: spec.height, fps: spec.fps, durationMs: resolved.totalMs, outFile, ...(audioFile ? { audioFile } : {}) }),
      outFile,
      thumbnailSceneIndex: resolved.thumbnailScene,
      cancel,
      ...(clipFiles.length > 0 ? { clipFiles } : {}),
    };

    const done = await new Promise<Extract<VideoWorkerMessage, { type: 'done'; op: 'render' }>>((resolve, reject) => {
      const w = new Worker(file, { workerData: data, transferList: images.map((image) => image.buffer as ArrayBuffer), stdout: true, stderr: true });
      worker = w;
      w.stdout.resume();
      w.stderr.resume();

      let settled = false;
      let stopping: MediaError | null = null;
      let graceTimer: NodeJS.Timeout | undefined;
      const settle = (error: Error | null, value?: Extract<VideoWorkerMessage, { type: 'done'; op: 'render' }>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value as Extract<VideoWorkerMessage, { type: 'done'; op: 'render' }>);
      };
      // Ask the worker to stop (it kills FFmpeg and waits for it), kill FFmpeg from here as
      // well in case the worker is busy, and give up waiting after a short grace period.
      const stop = (reason: MediaError) => {
        if (settled || stopping) return;
        stopping = reason;
        Atomics.store(cancel, 0, 1);
        if (ffmpegPid) killQuietly(ffmpegPid);
        for (const pid of decoderPids) killQuietly(pid);
        graceTimer = setTimeout(() => settle(reason), STOP_GRACE_MS);
      };
      const onAbort = () => stop(new MediaError('aborted', 'The render was cancelled.'));
      const timer = setTimeout(
        () => stop(new MediaError('timeout', `The render took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`, { timeoutMs })),
        timeoutMs,
      );
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();

      w.on('message', (message: VideoWorkerMessage) => {
        if (message.type === 'ffmpeg') {
          ffmpegPid = message.pid;
          if (stopping) killQuietly(message.pid);
        } else if (message.type === 'decoder') {
          decoderPids.add(message.pid);
          if (stopping) killQuietly(message.pid);
        } else if (message.type === 'decoder_exit') {
          decoderPids.delete(message.pid);
        } else if (message.type === 'progress') {
          if (stopping) return;
          try {
            opts.onProgress?.({ frame: message.frame, totalFrames: message.totalFrames, ratio: message.totalFrames ? message.frame / message.totalFrames : 0 });
          } catch {
            // A failing progress callback must not break the render.
          }
        } else if (message.type === 'done' && message.op === 'render') {
          settle(stopping, message);
        } else if (message.type === 'error') {
          settle(stopping ?? new MediaError(message.error.code, message.error.message, message.error.detail ? { detail: message.error.detail } : undefined));
        }
      });
      w.once('error', (error) => settle(stopping ?? new MediaError('render_failed', 'The video renderer stopped unexpectedly.', { detail: String(error.message).slice(0, 500) })));
      w.once('exit', () => settle(stopping ?? new MediaError('render_failed', 'The video renderer stopped before the video was finished.')));
    });

    let mp4: Buffer;
    try {
      mp4 = await readFile(outFile);
    } catch {
      throw new MediaError('render_failed', 'FFmpeg finished without writing a video file.');
    }
    let probe;
    try {
      probe = probeVideo(mp4);
    } catch {
      throw new MediaError('render_failed', 'FFmpeg wrote a file that is not a playable MP4.');
    }
    if (!probe.video) throw new MediaError('render_failed', 'FFmpeg wrote a file without a video track.');
    return {
      mp4,
      thumbnailPng: Buffer.from(done.thumbnailPng.buffer, done.thumbnailPng.byteOffset, done.thumbnailPng.byteLength),
      durationMs: probe.durationMs,
      width: probe.video.width,
      height: probe.video.height,
      fps: spec.fps,
      inputHash: resolved.inputHash,
      outputSha256: createHash('sha256').update(mp4).digest('hex'),
      captionsSrt: toSrt(resolved.cues),
      captionsVtt: toVtt(resolved.cues),
      ffmpegVersion: ffmpeg.version,
      warnings: [...resolved.warnings, ...done.warnings],
    };
  } finally {
    // Whatever happened: no FFmpeg, no worker, no files.
    if (ffmpegPid && isAlive(ffmpegPid)) killQuietly(ffmpegPid);
    for (const pid of decoderPids) if (isAlive(pid)) killQuietly(pid);
    await worker?.terminate().catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

/**
 * The frame of a presenter clip that a still of its scene shows (the scene's middle frame), or
 * null where FFmpeg is missing or the frame does not decode: the still then shows the scene's
 * plain background in its place.
 */
async function stillClipFrame(resolved: ResolvedVideo, sceneIndex: number, opts: { signal?: AbortSignal; ffmpegPath?: string }): Promise<Uint8Array | null> {
  const { spec } = resolved;
  const layer = spec.scenes[sceneIndex]?.video;
  const mp4 = layer ? resolved.clips[layer.clip] : undefined;
  if (!mp4) return null;
  const { timings } = sceneTimings(spec.scenes.map((scene) => scene.durationMs), spec.fps);
  const timing = timings[sceneIndex]!;
  const local = middleFrame(timing, crossfadeFrameCount(spec.crossfadeMs, spec.fps, timings)) - timing.startFrame;
  try {
    const rgba = await decodeClipFrame(mp4, (local * 1000) / spec.fps, { width: spec.width, height: spec.height, timeoutMs: 30_000, ...(layer?.matrix ? { matrix: layer.matrix } : {}), ...opts });
    // Its own buffer, so it can be handed to the worker.
    return rgba ? new Uint8Array(rgba) : null;
  } catch (error) {
    if (error instanceof MediaError && error.code === 'aborted') throw new MediaError('aborted', 'The preview was cancelled.');
    return null;
  }
}

/**
 * One frame from the middle of a scene as a PNG, for storyboard previews. Costs nothing, and
 * needs no FFmpeg unless the scene shows a presenter clip (one frame of it is decoded; without
 * FFmpeg the scene's background stands in). `width` scales the 1080 px frame down.
 */
export async function renderStill(input: VideoSpec, sceneIndex: number, opts: { width?: number; signal?: AbortSignal; ffmpegPath?: string } = {}): Promise<Buffer> {
  const resolved = resolveVideoSpec(input);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || sceneIndex >= resolved.spec.scenes.length) {
    throw new RangeError(`sceneIndex must be between 0 and ${resolved.spec.scenes.length - 1}.`);
  }
  if (opts.width !== undefined && (!Number.isFinite(opts.width) || opts.width < 16)) throw new RangeError('width must be at least 16 pixels.');
  if (opts.signal?.aborted) throw new MediaError('aborted', 'The preview was cancelled.');
  assertFontsPresent();
  const file = workerPath();
  const clipFrame = await stillClipFrame(resolved, sceneIndex, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.ffmpegPath ? { ffmpegPath: opts.ffmpegPath } : {}) });
  const images = copyImages(resolved.images);
  const data: VideoWorkerData = {
    op: 'still',
    spec: resolved.spec,
    images,
    fontsDir: fontsDir(),
    fonts: [...FONT_FACES],
    sceneIndex,
    ...(opts.width ? { outputWidth: opts.width } : {}),
    ...(clipFrame ? { clipFrames: [{ scene: sceneIndex, rgba: clipFrame }] } : {}),
  };
  const transfer = [...images.map((image) => image.buffer as ArrayBuffer), ...(clipFrame ? [clipFrame.buffer as ArrayBuffer] : [])];
  const worker = new Worker(file, { workerData: data, transferList: transfer, stdout: true, stderr: true });
  worker.stdout.resume();
  worker.stderr.resume();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new MediaError('timeout', 'Drawing the preview took too long and was stopped.')), 60_000);
      const onAbort = () => reject(new MediaError('aborted', 'The preview was cancelled.'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      worker.on('message', (message: VideoWorkerMessage) => {
        if (message.type === 'done' && message.op === 'still') {
          cleanup();
          resolve(Buffer.from(message.png.buffer, message.png.byteOffset, message.png.byteLength));
        } else if (message.type === 'error') {
          cleanup();
          reject(new MediaError(message.error.code, message.error.message, message.error.detail ? { detail: message.error.detail } : undefined));
        }
      });
      worker.once('error', (error) => {
        cleanup();
        reject(new MediaError('render_failed', 'The preview could not be drawn.', { detail: String(error.message).slice(0, 500) }));
      });
      worker.once('exit', () => {
        cleanup();
        reject(new MediaError('render_failed', 'The preview could not be drawn.'));
      });
    });
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}
