/**
 * The soundtrack of a video, built in plain Node (no FFmpeg): a 16-bit PCM WAV, 48 kHz stereo,
 * the format the encoder turns into the AAC track (see ENCODE in ./ffmpeg).
 *
 * Segments are laid on a silent buffer as long as the video, each from its start time on the
 * video's timeline, cut at its `maxMs` (normally the end of its scene) and at the end of the
 * video, with a short fade at each edge so no segment starts or stops with a click. Where
 * segments overlap they are mixed. Typical segments: the lip-synced sound of a presenter clip
 * (`decodeClipAudio`), an approved voice line for an audio-driven clip, a voice-over on a page
 * scene. `sceneTimeline` gives the exact start of each scene.
 *
 * The same segments always give the same bytes.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { MediaError } from '../errors';

export const SOUNDTRACK_FORMAT = { sampleRate: 48_000, channels: 2, bitsPerSample: 16 } as const;
/** Each segment fades in and out over this long. */
export const SOUNDTRACK_FADE_MS = 15;
/** Longest soundtrack, and longest stretch of a WAV that is ever decoded (the longest video plus a second). */
const MAX_SOUNDTRACK_MS = 181_000;
const SAMPLES_PER_MS = SOUNDTRACK_FORMAT.sampleRate / 1000;

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  encoding: 'pcm' | 'float';
  /** Sample frames (one sample for every channel). */
  frames: number;
  durationMs: number;
  /** Where the samples start, and how many bytes of them there are. */
  dataOffset: number;
  dataBytes: number;
}

const u16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number): number => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const tag = (b: Uint8Array, o: number): string => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);

function unreadable(label: string, why: string): MediaError {
  return new MediaError('unreadable', `${label} is not a WAV file this renderer can read: ${why}`);
}

/**
 * Format and length of a WAV file, from its header. Accepts integer PCM (8, 16, 24 or 32 bit)
 * and 32-bit float, mono or stereo, also in the extensible format. Throws MediaError
 * `unreadable` for anything else.
 */
export function wavInfo(bytes: Uint8Array, label = 'The audio'): WavInfo {
  if (bytes.length < 12 || tag(bytes, 0) !== 'RIFF' || tag(bytes, 8) !== 'WAVE') throw unreadable(label, 'it has no RIFF/WAVE header.');
  let format: { code: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: { offset: number; bytes: number } | null = null;
  let pos = 12;
  while (pos + 8 <= bytes.length && !data) {
    const id = tag(bytes, pos);
    const size = u32(bytes, pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw unreadable(label, 'its format chunk is too short.');
      let code = u16(bytes, body);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (code === 0xfffe && size >= 40 && body + 26 <= bytes.length) code = u16(bytes, body + 24);
      format = { code, channels: u16(bytes, body + 2), sampleRate: u32(bytes, body + 4), bits: u16(bytes, body + 14) };
    } else if (id === 'data') {
      // A streamed WAV may carry 0 or 0xFFFFFFFF here: the samples then run to the end of the file.
      const available = bytes.length - body;
      data = { offset: body, bytes: size === 0 || size === 0xffffffff || size > available ? available : size };
    }
    pos = body + size + (size % 2);
  }
  if (!format) throw unreadable(label, 'it has no format chunk.');
  if (!data) throw unreadable(label, 'it has no sample data.');
  const encoding = format.code === 1 ? 'pcm' : format.code === 3 ? 'float' : null;
  if (!encoding) throw unreadable(label, `its sample format (${format.code}) is not PCM or float.`);
  if (encoding === 'pcm' ? ![8, 16, 24, 32].includes(format.bits) : format.bits !== 32) throw unreadable(label, `${format.bits}-bit ${encoding} samples are not supported.`);
  if (format.channels < 1 || format.channels > 2) throw unreadable(label, `it has ${format.channels} channels; use mono or stereo.`);
  if (format.sampleRate < 8000 || format.sampleRate > 192_000) throw unreadable(label, `its sample rate (${format.sampleRate} Hz) is out of range.`);
  const frameBytes = (format.channels * format.bits) / 8;
  const frames = Math.floor(data.bytes / frameBytes);
  return {
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitsPerSample: format.bits,
    encoding,
    frames,
    durationMs: (frames * 1000) / format.sampleRate,
    dataOffset: data.offset,
    dataBytes: frames * frameBytes,
  };
}

/**
 * Decode a WAV into one Float32Array per channel (-1..1). `maxFrames` stops early, so a long
 * file costs only the part that is used.
 */
export function readWav(bytes: Uint8Array, opts: { label?: string; maxFrames?: number } = {}): WavInfo & { channelData: Float32Array[] } {
  const info = wavInfo(bytes, opts.label);
  const frames = Math.max(0, Math.min(info.frames, opts.maxFrames ?? info.frames));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const step = info.bitsPerSample / 8;
  const channelData = Array.from({ length: info.channels }, () => new Float32Array(frames));
  let at = info.dataOffset;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < info.channels; c++) {
      let value: number;
      if (info.encoding === 'float') value = view.getFloat32(at, true);
      else if (step === 2) value = view.getInt16(at, true) / 32768;
      else if (step === 1) value = (view.getUint8(at) - 128) / 128;
      else if (step === 3) value = ((view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16)) / 8388608);
      else value = view.getInt32(at, true) / 2147483648;
      channelData[c]![i] = Number.isFinite(value) ? value : 0;
      at += step;
    }
  }
  return { ...info, frames, durationMs: (frames * 1000) / info.sampleRate, dataBytes: frames * step * info.channels, channelData };
}

/** A 16-bit PCM WAV with the canonical 44-byte header. `samples` are interleaved. */
export function encodeWav(samples: Int16Array, opts: { sampleRate?: number; channels?: number } = {}): Uint8Array {
  const out = wavShell(samples.length * 2, opts);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i]!, true);
  return out;
}

/** The same, from raw little-endian 16-bit PCM bytes (what FFmpeg writes with `-f s16le`). */
export function pcm16leToWav(pcm: Uint8Array, opts: { sampleRate?: number; channels?: number } = {}): Uint8Array {
  const frameBytes = 2 * (opts.channels ?? SOUNDTRACK_FORMAT.channels);
  const usable = pcm.length - (pcm.length % frameBytes);
  const out = wavShell(usable, opts);
  out.set(pcm.subarray(0, usable), 44);
  return out;
}

/** A WAV header followed by room for `dataBytes` of 16-bit samples. */
function wavShell(dataBytes: number, opts: { sampleRate?: number; channels?: number }): Uint8Array {
  const sampleRate = opts.sampleRate ?? SOUNDTRACK_FORMAT.sampleRate;
  const channels = opts.channels ?? SOUNDTRACK_FORMAT.channels;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  return out;
}

export interface SoundtrackSegment {
  /** Start on the video's timeline in milliseconds; fractions allowed (see `sceneTimeline`). */
  startMs: number;
  /** PCM WAV at 48 kHz, mono or stereo (`decodeClipAudio` and the voice providers give one). */
  wav: Uint8Array;
  /** Longest stretch to use, normally the length of the segment's scene. Default: all of it. */
  maxMs?: number;
  /** Linear gain, 0 to 4. Default 1. */
  gain?: number;
  /** Names the segment in warnings, for example "scene hook". */
  label?: string;
}

export interface Soundtrack {
  /** 16-bit PCM WAV, 48 kHz stereo: give it to the renderer as `VideoSpec.audio`. */
  wav: Uint8Array;
  sha256: string;
  durationMs: number;
  /** Where each segment landed, in samples at 48 kHz (same order as the input; left-out segments have 0 samples). */
  placed: { label?: string; startSample: number; samples: number }[];
  /** Words cut at a scene's end, overlapping segments, clipping. */
  warnings: string[];
}

const segmentSchema = z.object({
  startMs: z.number().finite().min(0),
  wav: z.instanceof(Uint8Array, { message: 'must be WAV bytes' }),
  maxMs: z.number().finite().gt(0).optional(),
  gain: z.number().finite().min(0).max(4).optional(),
  label: z.string().max(80).optional(),
});

const soundtrackSchema = z.object({
  totalMs: z.number().finite().gt(0).max(MAX_SOUNDTRACK_MS),
  segments: z.array(segmentSchema).max(100),
});

const seconds = (samples: number): string => `${(samples / SOUNDTRACK_FORMAT.sampleRate).toFixed(2)} s`;

/** Gain of sample `i` of `n` with a linear fade of `fade` samples at each edge. */
function edgeGain(i: number, n: number, fade: number): number {
  if (fade <= 0) return 1;
  const fadeIn = i < fade ? (i + 0.5) / fade : 1;
  const fadeOut = i >= n - fade ? (n - i - 0.5) / fade : 1;
  return Math.min(fadeIn, fadeOut);
}

/**
 * Lay the segments on a silent stereo track of `totalMs` (the video's length: the sum of its
 * scene durations). Throws ValidationError for bad input and MediaError for a WAV it cannot use.
 */
export function buildSoundtrack(input: { totalMs: number; segments: readonly SoundtrackSegment[] }): Soundtrack {
  const parsed = soundtrackSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'soundtrack';
    throw new ValidationError(`The soundtrack is not valid: ${where} ${issue?.message ?? 'is invalid'}.`);
  }
  const totalSamples = Math.round(parsed.data.totalMs * SAMPLES_PER_MS);
  const fadeSamples = Math.round(SOUNDTRACK_FADE_MS * SAMPLES_PER_MS);
  const mix = new Float32Array(totalSamples * 2);
  const warnings: string[] = [];
  const placed: Soundtrack['placed'] = [];
  const spans: { label: string; start: number; end: number }[] = [];

  parsed.data.segments.forEach((segment, n) => {
    const label = segment.label?.trim() || `segment ${n + 1}`;
    const start = Math.round(segment.startMs * SAMPLES_PER_MS);
    const keep = (samples: number) => placed.push({ ...(segment.label ? { label: segment.label } : {}), startSample: start, samples });
    if (start >= totalSamples) {
      warnings.push(`The sound of ${label} starts after the video ends, so it was left out.`);
      keep(0);
      return;
    }
    const limit = Math.min(totalSamples - start, segment.maxMs === undefined ? Number.POSITIVE_INFINITY : Math.round(segment.maxMs * SAMPLES_PER_MS));
    const info = wavInfo(segment.wav, `The sound of ${label}`);
    if (info.sampleRate !== SOUNDTRACK_FORMAT.sampleRate) {
      throw new ValidationError(`The sound of ${label} is sampled at ${info.sampleRate} Hz. Soundtrack segments must be 48 kHz WAV files.`);
    }
    const audio = readWav(segment.wav, { label: `The sound of ${label}`, maxFrames: limit });
    const count = audio.frames;
    if (count === 0) {
      keep(0);
      return;
    }
    if (info.frames > count) {
      const cut = info.frames - count;
      const where = segment.maxMs !== undefined && count === Math.round(segment.maxMs * SAMPLES_PER_MS) ? 'its scene ends' : 'the video ends';
      // Under a frame of trailing audio is rounding, not lost words.
      if (cut > SOUNDTRACK_FORMAT.sampleRate / 30) warnings.push(`The sound of ${label} is ${seconds(info.frames)} long, but ${where} after ${seconds(count)}: its last ${seconds(cut)} were cut.`);
    }
    const gain = segment.gain ?? 1;
    const fade = Math.min(fadeSamples, Math.floor(count / 2));
    const left = audio.channelData[0]!;
    const right = audio.channelData[1] ?? left;
    for (let i = 0; i < count; i++) {
      const g = gain * edgeGain(i, count, fade);
      const at = (start + i) * 2;
      mix[at] = mix[at]! + left[i]! * g;
      mix[at + 1] = mix[at + 1]! + right[i]! * g;
    }
    for (const other of spans) {
      const overlap = Math.min(other.end, start + count) - Math.max(other.start, start);
      if (overlap > fadeSamples * 2) warnings.push(`The sounds of ${other.label} and ${label} overlap for ${seconds(overlap)}; they are mixed.`);
    }
    spans.push({ label, start, end: start + count });
    keep(count);
  });

  const samples = new Int16Array(mix.length);
  let clipped = 0;
  for (let i = 0; i < mix.length; i++) {
    const value = Math.round(mix[i]! * 32768);
    if (value > 32767 || value < -32768) clipped++;
    samples[i] = Math.max(-32768, Math.min(32767, value));
  }
  if (clipped > 0) warnings.push(`The soundtrack is too loud in ${clipped} samples and was clipped there. Lower the gain of the overlapping sounds.`);
  const wav = encodeWav(samples);
  return {
    wav,
    sha256: createHash('sha256').update(wav).digest('hex'),
    durationMs: totalSamples / SAMPLES_PER_MS,
    placed,
    warnings,
  };
}
