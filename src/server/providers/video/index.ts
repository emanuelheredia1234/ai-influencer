/**
 * Video renderer provider (ARCHITECTURE §7). The creative domain renders through this layer
 * and never calls FFmpeg or the media library's renderer directly.
 *
 * Two renderers:
 * - `local_ffmpeg`: frames drawn on this server and encoded with FFmpeg. There is no provider
 *   bill, so the cost it reports is the assumed cost per finished clip that the caller passes
 *   in, labeled `modeled` (REQUIREMENTS B3: "replace with actual usage" once a billed provider
 *   exists).
 * - `simulator`: used when FFmpeg is not usable. It returns a short pre-encoded placeholder
 *   clip, a real thumbnail and real caption files, so the rest of the product keeps working.
 *   Its results say `simulated: true` and must never be published.
 *
 * Unlike the other providers this one needs no workspace context: it has no credentials.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { ValidationError } from '@/lib/errors';
import { toSrt, toVtt } from '@/server/media/captions';
import { MediaError } from '@/server/media/errors';
import { mediaAsset } from '@/server/media/paths';
import {
  detectFfmpeg,
  probeVideo,
  renderStill,
  renderVideo,
  resolveVideoSpec,
  type RenderOptions,
  type RenderOutput,
  type VideoSpec,
} from '@/server/media/video';
import type { ConnectionStatus } from '../types';

export type { RenderOptions, RenderOutput, RenderProgress, VideoSpec } from '@/server/media/video';
export { renderStill, specFromStoryboard, videoInputHash, type StoryboardExtras } from '@/server/media/video';

export interface VideoQuoteInput {
  clipCount: number;
  /** Assumed cost of one finished clip across all attempts, in minor units (workspace setting). */
  assumedClipCostMinor: number;
}

export interface VideoQuote {
  /** The most this work can cost: what the budget must reserve before the job starts. */
  estimateMaxMinor: number;
  /** One sentence saying where the number comes from. */
  basis: string;
}

export interface VideoRenderOptions extends RenderOptions {
  /** Assumed cost of this clip in minor units; returned as the modeled production cost. */
  assumedClipCostMinor: number;
}

export interface VideoRenderResult extends RenderOutput {
  /** Cost to settle against the reservation, in minor units. */
  actualCostMinor: number;
  /** `modeled`: an assumption, no bill exists. `billed`: taken from a provider's bill. */
  costBasis: 'modeled' | 'billed';
  /** True when the MP4 is the simulator's placeholder clip, not a render of the spec. */
  simulated: boolean;
}

export interface VideoRenderer {
  id: 'local_ffmpeg' | 'simulator';
  quote(input: VideoQuoteInput): VideoQuote;
  render(spec: VideoSpec, opts: VideoRenderOptions): Promise<VideoRenderResult>;
}

function assertMinor(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new ValidationError(`${name} must be a whole number of minor units, zero or more.`);
}

function quote(input: VideoQuoteInput, sentence: string): VideoQuote {
  assertMinor(input.assumedClipCostMinor, 'assumedClipCostMinor');
  if (!Number.isSafeInteger(input.clipCount) || input.clipCount < 0) throw new ValidationError('clipCount must be a whole number, zero or more.');
  const clips = `${input.clipCount} ${input.clipCount === 1 ? 'clip' : 'clips'}`;
  return {
    estimateMaxMinor: input.clipCount * input.assumedClipCostMinor,
    basis: `Modeled: ${clips} at the assumed cost per finished clip. ${sentence}`,
  };
}

const localFfmpegRenderer: VideoRenderer = {
  id: 'local_ffmpeg',
  quote: (input) => quote(input, 'Rendering runs on this server with FFmpeg, so there is no provider bill.'),
  async render(spec, opts) {
    const { assumedClipCostMinor, ...renderOptions } = opts;
    assertMinor(assumedClipCostMinor, 'assumedClipCostMinor');
    const output = await renderVideo(spec, renderOptions);
    return { ...output, actualCostMinor: assumedClipCostMinor, costBasis: 'modeled', simulated: false };
  },
};

export const SIMULATED_CLIP_FILE = 'simulated-clip.mp4';
let simulatedClip: Buffer | undefined;

function loadSimulatedClip(): Buffer {
  if (simulatedClip) return simulatedClip;
  const file = mediaAsset(SIMULATED_CLIP_FILE);
  if (!existsSync(file)) throw new Error(`Simulator clip is missing: ${file}. It ships in assets/media; set ASSETS_DIR if assets live elsewhere.`);
  simulatedClip = readFileSync(file);
  return simulatedClip;
}

/** An MP4 `free` box: players skip it. Used to make each simulated file distinct. */
function freeBox(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const box = Buffer.alloc(8 + payload.length);
  box.writeUInt32BE(box.length, 0);
  box.write('free', 4, 'latin1');
  payload.copy(box, 8);
  return box;
}

const simulatorRenderer: VideoRenderer = {
  id: 'simulator',
  quote: (input) => quote(input, 'FFmpeg is not available, so renders are simulated with a placeholder clip.'),
  async render(spec, opts) {
    assertMinor(opts.assumedClipCostMinor, 'assumedClipCostMinor');
    const resolved = resolveVideoSpec(spec);
    if (opts.signal?.aborted) throw new MediaError('aborted', 'The render was cancelled.');
    // The placeholder bytes, tagged with the input hash: two different specs never share a
    // render hash, and the same spec always gives the same file.
    const mp4 = Buffer.concat([loadSimulatedClip(), freeBox(`simulated render ${resolved.inputHash}`)]);
    const probe = probeVideo(mp4);
    // Stills need the canvas only, so the thumbnail is the real first look of this storyboard.
    const thumbnailPng = await renderStill(spec, resolved.thumbnailScene, { signal: opts.signal });
    const totalFrames = Math.round((resolved.totalMs * resolved.spec.fps) / 1000);
    try {
      opts.onProgress?.({ frame: totalFrames, totalFrames, ratio: 1 });
    } catch {
      // A failing progress callback must not break the render.
    }
    return {
      mp4,
      thumbnailPng,
      durationMs: probe.durationMs,
      width: probe.video?.width ?? resolved.spec.width,
      height: probe.video?.height ?? resolved.spec.height,
      fps: resolved.spec.fps,
      inputHash: resolved.inputHash,
      outputSha256: createHash('sha256').update(mp4).digest('hex'),
      captionsSrt: toSrt(resolved.cues),
      captionsVtt: toVtt(resolved.cues),
      ffmpegVersion: 'simulator',
      warnings: [...resolved.warnings, 'Simulated render: the video file is a placeholder clip, not this storyboard. Do not publish it.'],
      actualCostMinor: opts.assumedClipCostMinor,
      costBasis: 'modeled',
      simulated: true,
    };
  },
};

export interface VideoRendererOptions {
  /** FFmpeg binary to check. Default: `FFMPEG_PATH`, else `ffmpeg` on PATH. */
  ffmpegPath?: string;
  /** Always return the simulator (tests, and demo data that must not depend on the machine). */
  forceSimulator?: boolean;
}

/** The local FFmpeg renderer when FFmpeg is usable, otherwise the simulator. */
export async function getVideoRenderer(opts: VideoRendererOptions = {}): Promise<VideoRenderer> {
  if (opts.forceSimulator) return simulatorRenderer;
  const ffmpeg = await detectFfmpeg(opts.ffmpegPath);
  if (!ffmpeg.ok) return simulatorRenderer;
  if (!opts.ffmpegPath) return localFfmpegRenderer;
  // Bind the explicit binary so render uses the one that was checked.
  const ffmpegPath = opts.ffmpegPath;
  return { ...localFfmpegRenderer, render: (spec, renderOpts) => localFfmpegRenderer.render(spec, { ffmpegPath, ...renderOpts }) };
}

/** Status line for Settings → Connections. */
export async function describeVideoConnection(opts: { ffmpegPath?: string } = {}): Promise<ConnectionStatus> {
  const ffmpeg = await detectFfmpeg(opts.ffmpegPath);
  if (ffmpeg.ok) {
    return {
      key: 'video',
      label: 'Local FFmpeg',
      mode: 'live',
      detail: `Videos are rendered on this server with FFmpeg ${ffmpeg.version}. There is no provider bill; production cost is the assumed cost per clip.`,
      source: 'environment',
    };
  }
  return {
    key: 'video',
    label: 'Simulator',
    mode: 'simulated',
    detail: `${ffmpeg.error ?? 'FFmpeg is not available.'} Renders return a short placeholder clip with a real thumbnail and captions.`,
    source: 'none',
    action: 'Install FFmpeg on the server, or set FFMPEG_PATH to the binary, to render real videos.',
  };
}
