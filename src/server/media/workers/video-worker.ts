/**
 * Worker-thread entry for the video renderer. Built into assets/media/workers/video-worker.mjs
 * by ./build.ts; the calling side is ../video/render.ts.
 *
 * `render`: draws every frame with canvas and pipes raw RGBA into FFmpeg's stdin. FFmpeg only
 * converts and encodes. Drawing a frame blocks this thread for 10 to 20 ms, which is why it
 * runs here and not on the server's event loop. A scene that shows a presenter clip gets its
 * frames from a second FFmpeg process that decodes the clip to raw RGBA at the frame size;
 * those decoders run one at a time, each only while its scene is on screen.
 * `still`: draws one frame and returns it as a PNG. No FFmpeg involved (a presenter clip's
 * frame, if any, is decoded by the calling thread and handed over).
 *
 * The worker starts FFmpeg itself and is the one that waits for it to exit, so a cancelled
 * render leaves no process behind. The calling thread asks for a stop through a shared flag,
 * and knows every process id in case it has to kill one itself.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { parentPort, workerData } from 'node:worker_threads';
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { DisclosureFitError, registerFonts, Stage } from './draw';
import type { VideoWorkerData, VideoWorkerMessage, WorkerFailure } from './protocol';

class Failure extends Error {
  readonly failure: WorkerFailure;

  constructor(code: WorkerFailure['code'], message: string, detail?: string) {
    super(message);
    this.failure = detail ? { code, message, detail } : { code, message };
  }
}

function post(message: VideoWorkerMessage, transfer: ArrayBuffer[] = []): void {
  parentPort?.postMessage(message, transfer);
}

async function decodeImages(images: Uint8Array[]): Promise<Image[]> {
  const out: Image[] = [];
  for (const [i, bytes] of images.entries()) {
    try {
      out.push(await loadImage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
    } catch {
      throw new Failure('unreadable', `Image ${i + 1} of the video could not be decoded. Use a PNG, JPEG or WebP file.`);
    }
  }
  return out;
}

type RenderData = Extract<VideoWorkerData, { op: 'render' }>;

/**
 * One presenter clip as raw RGBA frames: an FFmpeg decoder that resamples the clip to the video's
 * frame rate and scales and crops it to fill the frame. Frames are taken in order; asking for a
 * frame past the end of the clip returns its last frame (the clip holds). At most two decoded
 * frames wait in memory: the decoder is paused until they are taken.
 */
class ClipReader {
  private child: ChildProcess | null = null;
  private stdout: Readable | null = null;
  private ended = false;
  private exited: Promise<void> = Promise.resolve();
  private stderr = '';
  private readonly queue: Buffer[] = [];
  private partial: Buffer | null = null;
  private filled = 0;
  private waiter: (() => void) | null = null;
  private last: Buffer | null = null;
  private closed = false;
  private readonly frameBytes: number;
  /** Frames taken so far. */
  delivered = 0;

  constructor(
    private readonly o: { ffmpegPath: string; file: string; width: number; height: number; fps: number; frames: number; matrix?: 'bt709'; label: string },
  ) {
    this.frameBytes = o.width * o.height * 4;
  }

  private start(): void {
    const { width, height, fps, frames } = this.o;
    const matrix = this.o.matrix ? `:in_color_matrix=${this.o.matrix}` : '';
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin',
      // Only the local file, read as MP4 whatever is inside it.
      '-protocol_whitelist', 'file', '-f', 'mp4', '-i', this.o.file,
      '-an', '-sn', '-dn',
      // The clip's own time zero is the scene's first frame.
      '-vf', `fps=${fps}:start_time=0,scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bicubic${matrix},crop=${width}:${height},format=rgba`,
      '-frames:v', String(frames),
      '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ];
    const child = spawn(this.o.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.stdout = child.stdout;
    this.exited = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.ended = true;
        if (child.pid) post({ type: 'decoder_exit', pid: child.pid });
        this.wake();
        resolve();
      };
      child.once('close', finish);
      child.once('error', (error: NodeJS.ErrnoException) => {
        this.stderr = `${this.stderr}${error.code ?? error.message}`.slice(-2000);
        finish();
      });
    });
    child.stdout.on('data', (chunk: Buffer) => this.take(chunk));
    const end = () => {
      this.ended = true;
      this.wake();
    };
    child.stdout.once('end', end);
    child.stdout.once('close', end);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-2000);
    });
    if (child.pid) post({ type: 'decoder', pid: child.pid });
  }

  /** Cut the decoder's output into whole frames. */
  private take(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length) {
      const frame = (this.partial ??= Buffer.allocUnsafe(this.frameBytes));
      const n = Math.min(this.frameBytes - this.filled, chunk.length - at);
      chunk.copy(frame, this.filled, at, at + n);
      this.filled += n;
      at += n;
      if (this.filled === this.frameBytes) {
        this.queue.push(frame);
        this.partial = null;
        this.filled = 0;
      }
    }
    if (this.queue.length >= 2) this.stdout?.pause();
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  /** The next whole frame, or null once the decoder has no more (a partial last frame is dropped). */
  private async nextFrame(): Promise<Buffer | null> {
    for (;;) {
      const frame = this.queue.shift();
      if (frame) {
        if (this.queue.length < 2 && !this.ended) this.stdout?.resume();
        return frame;
      }
      if (this.ended) return null;
      this.stdout?.resume();
      // Woken only by the decoder: more output, its end, or its exit.
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }

  /**
   * The clip's frame for frame `local` of its scene, and whether it is a new one. Throws when
   * the clip has no frame at all.
   */
  async frameAt(local: number): Promise<{ rgba: Buffer; fresh: boolean }> {
    if (!this.child && !this.closed) this.start();
    let fresh = false;
    const want = Math.min(local, this.o.frames - 1);
    while (this.delivered <= want && !this.closed) {
      const frame = await this.nextFrame();
      if (!frame) break;
      this.last = frame;
      this.delivered++;
      fresh = true;
    }
    if (!this.last) {
      await this.close();
      throw new Failure('render_failed', `${this.o.label} could not be decoded. Generate the clip again or check that it is a playable MP4.`, this.stderr.trim().split('\n').slice(-4).join(' | '));
    }
    // Every frame this scene needs has been taken, or the clip has no more: stop the decoder
    // now, so the next one can start.
    if (this.delivered >= this.o.frames || (this.ended && this.queue.length === 0)) await this.close();
    return { rgba: this.last, fresh };
  }

  /** Stop the decoder (if it still runs) and wait until it has exited. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.partial = null;
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    this.stdout?.destroy();
    await this.exited;
  }
}

/** The presenter clips of a render: which decoder feeds which scene, and what to warn about. */
class ClipFrames {
  private readonly readers = new Map<number, ClipReader>();

  constructor(
    private readonly data: RenderData,
    private readonly stage: Stage,
  ) {}

  /** Hand the stage the clip frames that frame `frame` shows (decoders start and stop with their scenes). */
  async prepare(frame: number): Promise<void> {
    for (const step of this.stage.framePlan(frame)) {
      if (!this.stage.showsClip(step.scene)) continue;
      let reader = this.readers.get(step.scene);
      if (!reader) {
        const scene = this.data.spec.scenes[step.scene]!;
        const file = scene.video ? this.data.clipFiles?.[scene.video.clip] : undefined;
        if (!file) throw new Failure('render_failed', `The presenter clip of scene ${step.scene + 1} was not handed to the renderer.`);
        reader = new ClipReader({
          ffmpegPath: this.data.ffmpegPath,
          file,
          width: this.stage.width,
          height: this.stage.height,
          fps: this.stage.fps,
          frames: this.stage.clipFramesNeeded(step.scene),
          ...(scene.video?.matrix ? { matrix: scene.video.matrix } : {}),
          label: `The presenter clip of scene ${step.scene + 1}`,
        });
        this.readers.set(step.scene, reader);
      }
      const { rgba, fresh } = await reader.frameAt(step.local);
      if (fresh) this.stage.setClipFrame(step.scene, rgba);
    }
  }

  /** A clip shorter than its scene held its last frame. */
  warnings(): string[] {
    const out: string[] = [];
    for (const [index, reader] of [...this.readers.entries()].sort((a, b) => a[0] - b[0])) {
      const frames = this.stage.timings[index]!.frames;
      if (reader.delivered >= frames) continue;
      const s = (n: number) => `${(n / this.stage.fps).toFixed(2)} s`;
      const id = this.data.spec.scenes[index]!.id;
      out.push(`The presenter clip of scene ${index + 1} (${id}) is ${s(reader.delivered)} long, shorter than the scene (${s(frames)}): its last frame is held for ${s(frames - reader.delivered)}.`);
    }
    return out;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.readers.values()].map((reader) => reader.close()));
  }
}

async function renderStill(data: Extract<VideoWorkerData, { op: 'still' }>, stage: Stage): Promise<void> {
  const { canvas, g } = stage.newFrameCanvas();
  for (const clip of data.clipFrames ?? []) stage.setClipFrame(clip.scene, clip.rgba);
  stage.drawFrame(g, stage.middleFrameOf(data.sceneIndex));
  let out = canvas;
  if (data.outputWidth && data.outputWidth < stage.width) {
    const width = Math.max(16, Math.round(data.outputWidth));
    const height = Math.round((stage.height * width) / stage.width);
    out = createCanvas(width, height);
    const small = out.getContext('2d');
    small.imageSmoothingEnabled = true;
    small.imageSmoothingQuality = 'high';
    small.drawImage(canvas, 0, 0, width, height);
  }
  const png = new Uint8Array(await out.encode('png'));
  post({ type: 'done', op: 'still', png, width: out.width, height: out.height, warnings: stage.warnings() }, [png.buffer as ArrayBuffer]);
}

async function renderVideo(data: RenderData, stage: Stage): Promise<void> {
  const cancelled = (): boolean => Atomics.load(data.cancel, 0) === 1;
  if (cancelled()) throw new Failure('aborted', 'The render was cancelled.');

  const child = spawn(data.ffmpegPath, data.ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  let exit: { code: number | null } | null = null;
  let spawnError: NodeJS.ErrnoException | null = null;
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      exit = { code };
      resolve();
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      exit ??= { code: null };
      resolve();
    });
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  // When FFmpeg dies the pipe breaks; the exit code below tells what happened.
  child.stdin.on('error', () => undefined);
  if (child.pid) post({ type: 'ffmpeg', pid: child.pid });

  const { canvas, g } = stage.newFrameCanvas();
  const thumbnailFrame = stage.middleFrameOf(data.thumbnailSceneIndex);
  let thumbnail: Uint8Array | null = null;
  const total = stage.totalFrames;
  const clips = new ClipFrames(data, stage);
  let written = 0;
  try {
    for (let frame = 0; frame < total; frame++) {
      if (cancelled() || exit) break;
      await clips.prepare(frame);
      if (cancelled() || exit) break;
      stage.drawFrame(g, frame);
      if (frame === thumbnailFrame) thumbnail = new Uint8Array(await canvas.encode('png'));
      // Raw RGBA, 4 bytes a pixel. Wait for the pipe to drain: never queue more than one frame.
      if (!child.stdin.write(canvas.data())) {
        await Promise.race([once(child.stdin, 'drain').catch(() => undefined), closed]);
      }
      written = frame + 1;
      if (written % 10 === 0 || written === total) post({ type: 'progress', frame: written, totalFrames: total });
    }
    if (cancelled()) throw new Failure('aborted', 'The render was cancelled.');
    if (!exit) {
      child.stdin.end();
      await closed;
    }
  } finally {
    // Every way out of the loop ends with FFmpeg stopped and waited for by this thread: the
    // clip decoders and the encoder.
    await clips.closeAll();
    if (!exit) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  const failed = spawnError as NodeJS.ErrnoException | null;
  if (failed) {
    throw new Failure('ffmpeg_unavailable', 'FFmpeg could not be started. Install FFmpeg or set FFMPEG_PATH.', String(failed.code ?? failed.message));
  }
  const code = (exit as { code: number | null } | null)?.code;
  if (code !== 0 || written !== total) {
    throw new Failure('render_failed', 'FFmpeg stopped with an error while encoding the video.', `exit ${code}; ${stderr.trim().split('\n').slice(-6).join(' | ')}`);
  }
  if (!thumbnail) {
    stage.drawFrame(g, thumbnailFrame);
    thumbnail = new Uint8Array(await canvas.encode('png'));
  }
  post({ type: 'done', op: 'render', frames: written, thumbnailPng: thumbnail, warnings: [...clips.warnings(), ...stage.warnings()] }, [thumbnail.buffer as ArrayBuffer]);
}

async function main(): Promise<void> {
  const data = workerData as VideoWorkerData;
  try {
    registerFonts(data.fontsDir, data.fonts);
    const stage = new Stage(data.spec, await decodeImages(data.images));
    if (data.op === 'still') await renderStill(data, stage);
    else await renderVideo(data, stage);
  } catch (error) {
    post({
      type: 'error',
      error:
        error instanceof Failure
          ? error.failure
          : error instanceof DisclosureFitError
            ? { code: 'render_failed', message: error.message }
          : { code: 'render_failed', message: 'The video frames could not be drawn.', detail: error instanceof Error ? error.message : String(error) },
    });
  }
}

void main();
