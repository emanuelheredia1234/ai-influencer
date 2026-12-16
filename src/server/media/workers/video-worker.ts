/**
 * Worker-thread entry for the video renderer. Built into assets/media/workers/video-worker.mjs
 * by ./build.ts; the calling side is ../video/render.ts.
 *
 * `render`: draws every frame with canvas and pipes raw RGBA into FFmpeg's stdin. FFmpeg only
 * converts and encodes. Drawing a frame blocks this thread for 10 to 20 ms, which is why it
 * runs here and not on the server's event loop.
 * `still`: draws one frame and returns it as a PNG. No FFmpeg involved.
 *
 * The worker starts FFmpeg itself and is the one that waits for it to exit, so a cancelled
 * render leaves no process behind. The calling thread asks for a stop through a shared flag.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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

async function renderStill(data: Extract<VideoWorkerData, { op: 'still' }>, stage: Stage): Promise<void> {
  const { canvas, g } = stage.newFrameCanvas();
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

async function renderVideo(data: Extract<VideoWorkerData, { op: 'render' }>, stage: Stage): Promise<void> {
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
  let written = 0;
  try {
    for (let frame = 0; frame < total; frame++) {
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
    // Every way out of the loop ends with FFmpeg stopped and waited for by this thread.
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
  post({ type: 'done', op: 'render', frames: written, thumbnailPng: thumbnail, warnings: stage.warnings() }, [thumbnail.buffer as ArrayBuffer]);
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
