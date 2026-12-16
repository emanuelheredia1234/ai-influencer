/**
 * Finding FFmpeg, and the one encode the studio produces.
 *
 * Encode target (the Upload-Post research, "one render that satisfies all four" of TikTok,
 * Instagram Reels, YouTube Shorts and Facebook Reels): MP4, H.264 High level 4.0, yuv420p,
 * 1080x1920, 30 fps, a closed 2-second GOP with no B-frames, AAC-LC 48 kHz stereo, the index
 * (moov) in front of the media, and no edit list.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, readdirSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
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
  /**
   * The soundtrack: a 16-bit PCM WAV, 48 kHz stereo (see ./audio). Padded with silence to the
   * video's length, or cut there. Absent: a generated silent track.
   */
  audioFile?: string;
}

/**
 * The complete FFmpeg argument list: raw RGBA frames on stdin, the soundtrack file or a
 * generated silent stereo track, one MP4 out. Nothing typed by a person ever goes into these
 * arguments.
 */
export function buildEncodeArgs(job: EncodeJob): string[] {
  const seconds = (job.durationMs / 1000).toFixed(3);
  const audioInput = job.audioFile
    ? // Input 1: the soundtrack, read as WAV whatever its name.
      ['-f', 'wav', '-i', job.audioFile]
    : // Input 1: silence. Uploaders expect an audio stream even when nobody speaks.
      ['-f', 'lavfi', '-t', seconds, '-i', `anullsrc=channel_layout=stereo:sample_rate=${ENCODE.audioSampleRate}`];
  return [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-nostdin', '-y',
    // Input 0: frames from the canvas.
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${job.width}x${job.height}`, '-framerate', String(job.fps), '-i', 'pipe:0',
    ...audioInput,
    // Canvas pixels are full-range sRGB. Convert with the BT.709 matrix explicitly; the default
    // conversion uses BT.601 and shifts the brand colors on HD players.
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
    // A soundtrack shorter than the video ends in silence rather than leaving the track short.
    ...(job.audioFile ? ['-af', 'apad'] : []),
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

export interface FfmpegLookup {
  env?: { PATH?: string };
  /** The app's root folder, where node_modules lives. Default: the working directory. */
  appRoot?: string;
  /** True when the path is an executable file. */
  isExecutable?: (path: string) => boolean;
  /** Entries of a directory, or [] when it cannot be read. */
  listDir?: (dir: string) => string[];
}

const NIX_STORE = '/nix/store';
/** Nix store entries that hold the FFmpeg binaries, for example `<hash>-ffmpeg-7.1.1-bin`. */
const NIX_FFMPEG = /^[0-9a-z]{32}-ffmpeg(?:-full|-headless)?-(\d+(?:\.\d+)*)-bin$/;

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Where to find FFmpeg when nothing names it, in this order:
 * 1. `ffmpeg` on PATH (a developer machine, the Replit workspace);
 * 2. the static build that the optional `ffmpeg-static` package downloads into node_modules
 *    when the app's packages are installed (a published Replit app, whose PATH may not hold the
 *    Nix packages);
 * 3. the newest FFmpeg in the Nix store.
 * Null when none has one.
 */
export function discoverFfmpeg(lookup: FfmpegLookup = {}): string | null {
  const env = lookup.env ?? process.env;
  const isExecutable = lookup.isExecutable ?? isExecutableFile;
  const listDir = lookup.listDir ?? readDir;

  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'ffmpeg');
    if (isExecutable(candidate)) return candidate;
  }

  // Not imported: bundlers rewrite the package's own path lookup, so read its fixed location.
  const bundled = join(lookup.appRoot ?? process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
  if (isExecutable(bundled)) return bundled;

  const found = listDir(NIX_STORE)
    .map((name) => ({ name, version: NIX_FFMPEG.exec(name)?.[1] }))
    .filter((entry): entry is { name: string; version: string } => entry.version !== undefined)
    .sort((a, b) => compareVersions(b.version, a.version) || a.name.localeCompare(b.name));
  for (const entry of found) {
    const candidate = join(NIX_STORE, entry.name, 'bin', 'ffmpeg');
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

const discovery = globalThis as unknown as { __studioFfmpegDiscovered?: string | null };

/**
 * The FFmpeg binary to run: the argument, else `FFMPEG_PATH`, else what `discoverFfmpeg` finds
 * (looked up once per process), else plain `ffmpeg` so the error message names it.
 */
export function resolveFfmpegPath(explicit?: string): string {
  const named = explicit?.trim() || process.env.FFMPEG_PATH?.trim();
  if (named) return named;
  if (discovery.__studioFfmpegDiscovered === undefined) discovery.__studioFfmpegDiscovered = discoverFfmpeg();
  return discovery.__studioFfmpegDiscovered ?? 'ffmpeg';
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
