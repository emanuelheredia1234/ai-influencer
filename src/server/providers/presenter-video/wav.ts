/**
 * Small, dependency-free WAV helpers: read a RIFF/WAVE header, pad PCM with silence, and the
 * simulator's deterministic "speech" (silence with a soft tick per word). Only uncompressed
 * PCM is handled; anything else is refused rather than guessed.
 */
import { sha256Hex } from '@/lib/crypto';

export interface WavInfo {
  /** 1 = integer PCM, 3 = IEEE float. */
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  /** Byte offset of the sample data. */
  dataOffset: number;
  dataBytes: number;
  durationMs: number;
}

const text = (b: Uint8Array, at: number, len: number) => String.fromCharCode(...b.subarray(at, at + len));

export function isWav(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 4) === 'WAVE';
}

/** Parse the header of a RIFF/WAVE file. Throws a plain Error with a short reason. */
export function parseWav(bytes: Uint8Array): WavInfo {
  if (!isWav(bytes)) throw new Error('Not a WAV file.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null;
  while (at + 8 <= bytes.length) {
    const id = text(bytes, at, 4);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw new Error('The WAV format chunk is too short.');
      let format = view.getUint16(body, true);
      if (format === 0xfffe && size >= 40) format = view.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE: sub-format GUID
      fmt = { format, channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bitsPerSample: view.getUint16(body + 14, true) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('The WAV data chunk comes before its format chunk.');
      if (fmt.channels < 1 || fmt.channels > 8 || fmt.sampleRate < 8_000 || fmt.sampleRate > 192_000 || ![8, 16, 24, 32].includes(fmt.bitsPerSample)) {
        throw new Error('The WAV format is not supported.');
      }
      // Streamed WAVs may carry 0 or 0xFFFFFFFF as the size: use what is there.
      const available = bytes.length - body;
      const dataBytes = size === 0 || size === 0xffffffff || size > available ? available : size;
      const frameBytes = (fmt.channels * fmt.bitsPerSample) / 8;
      const frames = Math.floor(dataBytes / frameBytes);
      return { ...fmt, dataOffset: body, dataBytes, durationMs: Math.round((frames / fmt.sampleRate) * 1000) };
    }
    at = body + size + (size % 2);
  }
  throw new Error('The WAV file has no data chunk.');
}

/** A 16-bit PCM WAV from interleaved samples. */
export function buildWav(samples: Int16Array, sampleRate: number, channels = 1): Uint8Array {
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const put = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  put(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i]!, true);
  return out;
}

/**
 * The same PCM audio followed by silence up to `minMs` (Wan 2.6 wants 3–30 s of driving audio).
 * Returns the input unchanged when it is long enough. Integer PCM only.
 */
export function padWav(bytes: Uint8Array, minMs: number): Uint8Array {
  const info = parseWav(bytes);
  if (info.durationMs >= minMs) return bytes;
  if (info.format !== 1) throw new Error('Only integer PCM WAV can be padded.');
  const frameBytes = (info.channels * info.bitsPerSample) / 8;
  const targetFrames = Math.ceil((minMs / 1000) * info.sampleRate);
  const targetBytes = targetFrames * frameBytes;
  const out = new Uint8Array(44 + targetBytes);
  const view = new DataView(out.buffer);
  out.set(bytes.subarray(0, 12), 0);
  const put = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, info.channels, true);
  view.setUint32(24, info.sampleRate, true);
  view.setUint32(28, info.sampleRate * frameBytes, true);
  view.setUint16(32, frameBytes, true);
  view.setUint16(34, info.bitsPerSample, true);
  put(36, 'data');
  view.setUint32(40, targetBytes, true);
  view.setUint32(4, 36 + targetBytes, true);
  out.set(bytes.subarray(info.dataOffset, info.dataOffset + Math.min(info.dataBytes, targetBytes)), 44);
  // 8-bit PCM is unsigned: its silence is 128, not 0.
  if (info.bitsPerSample === 8) out.fill(128, 44 + Math.min(info.dataBytes, targetBytes));
  return out;
}

/** Milliseconds of simulated speech per character. */
export const SIMULATED_MS_PER_CHAR = 60;
export const SIMULATED_SAMPLE_RATE = 48_000;

/**
 * The simulator's voice: 48 kHz mono silence, `SIMULATED_MS_PER_CHAR` per character, with a soft
 * 440 Hz tick (40 ms, faded) where each word starts. The same text gives the same bytes.
 */
export function simulatedSpeechWav(input: string): { wav: Uint8Array; durationMs: number; sha256: string } {
  const textIn = input.replace(/\s+/g, ' ').trim();
  const durationMs = Math.max(400, textIn.length * SIMULATED_MS_PER_CHAR);
  const rate = SIMULATED_SAMPLE_RATE;
  const samples = new Int16Array(Math.round((durationMs / 1000) * rate));
  const tickLen = Math.round(0.04 * rate);
  const fade = Math.round(0.005 * rate);
  for (const match of textIn.matchAll(/\S+/g)) {
    const start = Math.round(((match.index ?? 0) * SIMULATED_MS_PER_CHAR * rate) / 1000);
    for (let i = 0; i < tickLen && start + i < samples.length; i++) {
      const envelope = Math.min(1, i / fade, (tickLen - i) / fade);
      samples[start + i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.12 * 32767 * envelope);
    }
  }
  const wav = buildWav(samples, rate, 1);
  return { wav, durationMs, sha256: sha256Hex(wav) };
}
