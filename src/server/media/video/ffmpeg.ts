/**
 * Finding FFmpeg, and the one encode the studio produces.
 *
 * Encode target (the Upload-Post research, "one render that satisfies all four" of TikTok,
 * Instagram Reels, YouTube Shorts and Facebook Reels): MP4, H.264 High level 4.0, yuv420p,
 * 1080x1920, 30 fps, a closed 2-second GOP with no B-frames, AAC-LC 48 kHz stereo, the index
 * (moov) in front of the media, and no edit list.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ENCODE = {
  videoCodec: 'libx264',
  profile: 'high',
  level: '4.0',
  pixelFormat: 'yuv420p',
  preset: 'veryfast',
  crf: 20,
  /** Keyframe every 2 seconds at 30 fps; scene-cut keyframes off so the interval is exact. */
  gop: 60,
  bFrames: 0,
  audioCodec: 'aac',
  audioBitrate: '128k',
  audioSampleRate: 48_000,
  audioChannels: 2,
  color: 'bt709',
} as const;

export interface EncodeJob {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  outFile: string;
}

/**
 * The complete FFmpeg argument list: raw RGBA frames on stdin, a generated silent stereo track,
 * one MP4 out. Nothing typed by a person ever goes into these arguments.
 */
export function buildEncodeArgs(job: EncodeJob): string[] {
  const seconds = (job.durationMs / 1000).toFixed(3);
  return [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin', '-y',
    // Input 0: frames from the canvas.
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${job.width}x${job.height}`, '-framerate', String(job.fps), '-i', 'pipe:0',
    // Input 1: silence. Uploaders expect an audio stream even when nobody speaks.
    '-f', 'lavfi', '-t', seconds, '-i', `anullsrc=channel_layout=stereo:sample_rate=${ENCODE.audioSampleRate}`,
    // Canvas pixels are full-range sRGB. Convert with the BT.709 matrix explicitly; the default
    // conversion uses BT.601 and shifts the brand colors on HD players.
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-map', '0:v', '-map', '1:a', '-t', seconds,
    '-c:v', ENCODE.videoCodec, '-preset', ENCODE.preset, '-crf', String(ENCODE.crf),
    '-profile:v', ENCODE.profile, '-level:v', ENCODE.level, '-pix_fmt', ENCODE.pixelFormat,
    '-r', String(job.fps), '-g', String(ENCODE.gop), '-keyint_min', String(ENCODE.gop), '-sc_threshold', '0', '-bf', String(ENCODE.bFrames),
    '-colorspace', ENCODE.color, '-color_primaries', ENCODE.color, '-color_trc', ENCODE.color, '-color_range', 'tv',
    '-c:a', ENCODE.audioCodec, '-b:a', ENCODE.audioBitrate, '-ar', String(ENCODE.audioSampleRate), '-ac', String(ENCODE.audioChannels),
    // moov first (needs a seekable file, hence no pipe output) and no edit list.
    '-movflags', '+faststart', '-use_editlist', '0',
    // No encoder version strings or timestamps in the container.
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
    '-f', 'mp4', job.outFile,
  ];
}

export interface FfmpegInfo {
  ok: boolean;
  /** The binary that was tried: the argument, else `FFMPEG_PATH`, else `ffmpeg` on PATH. */
  path: string;
  version: string | null;
  hasLibx264: boolean;
  hasAac: boolean;
  /** Why rendering is unavailable, in words an owner can act on. Absent when `ok`. */
  error?: string;
}

const cache = new Map<string, { at: number; info: FfmpegInfo }>();
const FAILURE_TTL_MS = 30_000;

export function resolveFfmpegPath(explicit?: string): string {
  return explicit?.trim() || process.env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

/**
 * Check that FFmpeg runs and has the two encoders the render needs. A good result is cached
 * for the life of the process; a failure is retried after 30 seconds, so installing FFmpeg
 * does not need a restart.
 */
export async function detectFfmpeg(path?: string, opts: { refresh?: boolean } = {}): Promise<FfmpegInfo> {
  const bin = resolveFfmpegPath(path);
  const hit = cache.get(bin);
  if (hit && !opts.refresh && (hit.info.ok || Date.now() - hit.at < FAILURE_TTL_MS)) return hit.info;

  let info: FfmpegInfo;
  try {
    const { stdout: versionOut } = await execFileAsync(bin, ['-hide_banner', '-version'], { timeout: 8000, maxBuffer: 1 << 20 });
    const version = /^ffmpeg version (\S+)/m.exec(versionOut)?.[1] ?? null;
    if (!version) {
      info = { ok: false, path: bin, version: null, hasLibx264: false, hasAac: false, error: `"${bin}" ran but did not report an FFmpeg version.` };
    } else {
      const { stdout: encoders } = await execFileAsync(bin, ['-hide_banner', '-encoders'], { timeout: 8000, maxBuffer: 4 << 20 });
      const has = (name: string) => new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(encoders);
      const hasLibx264 = has('libx264');
      const hasAac = has('aac');
      const missing = [hasLibx264 ? null : 'H.264 (libx264)', hasAac ? null : 'AAC'].filter(Boolean);
      info = {
        ok: missing.length === 0,
        path: bin,
        version,
        hasLibx264,
        hasAac,
        ...(missing.length ? { error: `This FFmpeg build (${version}) has no ${missing.join(' or ')} encoder. Install a full FFmpeg build.` } : {}),
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    info = {
      ok: false,
      path: bin,
      version: null,
      hasLibx264: false,
      hasAac: false,
      error:
        code === 'ENOENT'
          ? `FFmpeg was not found at "${bin}". Install FFmpeg or set FFMPEG_PATH.`
          : `FFmpeg at "${bin}" could not be run (${code ?? 'it exited with an error'}).`,
    };
  }
  cache.set(bin, { at: Date.now(), info });
  return info;
}
