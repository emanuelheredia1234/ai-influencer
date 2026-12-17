/**
 * The soundtrack builder (plain Node, no FFmpeg): segment offsets to the sample, fades, cuts,
 * mixing, and the WAV formats it reads.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValidationError } from '@/lib/errors';
import { buildSoundtrack, encodeWav, MediaError, readWav, sceneTimeline, SOUNDTRACK_FADE_MS, wavInfo } from '@/server/media';

const RATE = 48_000;
const FADE = (SOUNDTRACK_FADE_MS * RATE) / 1000;

/** A constant level (a "DC" signal) is easy to follow through the mix: every sample says where it came from. */
function levelWav(level: number, ms: number, channels = 1): Uint8Array {
  return encodeWav(new Int16Array(Math.round((RATE * ms) / 1000) * channels).fill(level), { channels });
}

/** Interleaved stereo samples of a soundtrack WAV. */
function samplesOf(wav: Uint8Array): Int16Array {
  const info = wavInfo(wav);
  expect(info).toMatchObject({ sampleRate: RATE, channels: 2, bitsPerSample: 16, encoding: 'pcm' });
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const out = new Int16Array(info.dataBytes / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(info.dataOffset + i * 2, true);
  return out;
}

const left = (s: Int16Array, frame: number): number => s[frame * 2]!;
const right = (s: Int16Array, frame: number): number => s[frame * 2 + 1]!;
/** The gain of the first and last sample of a segment: half a step of the linear fade. */
const edge = (level: number): number => Math.round(level * (0.5 / FADE));

describe('buildSoundtrack', () => {
  it('lays each segment from its exact sample, with a short fade at both edges', () => {
    const track = buildSoundtrack({ totalMs: 2000, segments: [{ startMs: 250, wav: levelWav(16_384, 1000), label: 'scene hook' }] });
    expect(track.durationMs).toBe(2000);
    expect(track.placed).toEqual([{ label: 'scene hook', startSample: 12_000, samples: 48_000 }]);
    expect(track.warnings).toEqual([]);
    expect(track.sha256).toBe(createHash('sha256').update(track.wav).digest('hex'));

    const s = samplesOf(track.wav);
    expect(s.length).toBe(2 * 96_000);
    // Silence up to the segment, its first sample barely above it, full level once the fade is done.
    expect(left(s, 0)).toBe(0);
    expect(left(s, 11_999)).toBe(0);
    expect(left(s, 12_000)).toBe(edge(16_384));
    expect(left(s, 12_000)).toBeGreaterThan(0);
    expect(left(s, 12_000 + FADE / 2)).toBe(Math.round(16_384 * ((FADE / 2 + 0.5) / FADE)));
    expect(left(s, 12_000 + FADE)).toBe(16_384);
    expect(left(s, 12_000 + 24_000)).toBe(16_384);
    // The same at the end, mirrored; then silence again.
    expect(left(s, 12_000 + 48_000 - FADE - 1)).toBe(16_384);
    expect(left(s, 12_000 + 48_000 - 1)).toBe(edge(16_384));
    expect(left(s, 12_000 + 48_000)).toBe(0);
    expect(left(s, 95_999)).toBe(0);
    // A mono segment is played on both channels.
    for (const frame of [12_000, 12_500, 40_000, 59_999]) expect(right(s, frame)).toBe(left(s, frame));
  });

  it('starts a voice on the first frame of its scene, using the timeline of whole frames', () => {
    const timeline = sceneTimeline({ scenes: [{ id: 'page', durationMs: 1234 }, { id: 'hook', durationMs: 1766 }] });
    const hook = timeline.scenes[1]!;
    const track = buildSoundtrack({
      totalMs: timeline.totalMs,
      segments: [{ startMs: hook.startMs, maxMs: hook.endMs - hook.startMs, wav: levelWav(-12_000, 1766), label: 'scene hook' }],
    });
    // Frame 37 at 30 fps is sample 59 200 at 48 kHz (1600 samples a frame), not 1234 ms × 48.
    expect(track.placed[0]!.startSample).toBe(37 * 1600);
    const s = samplesOf(track.wav);
    expect(left(s, 37 * 1600 - 1)).toBe(0);
    expect(left(s, 37 * 1600)).toBe(edge(-12_000));
    expect(left(s, 37 * 1600 + FADE)).toBe(-12_000);
    // The scene runs 1766.67 ms to the end of the 3000 ms video: the 1766 ms voice fits whole.
    expect(track.placed[0]!.samples).toBe(1766 * 48);
    expect(left(s, 37 * 1600 + 1766 * 48)).toBe(0);
    expect(track.warnings).toEqual([]);
  });

  it('cuts a sound at the end of its scene and of the video, and says how much was lost', () => {
    const track = buildSoundtrack({
      totalMs: 3000,
      segments: [
        { startMs: 0, maxMs: 1000, wav: levelWav(8000, 1500), label: 'scene hook' },
        { startMs: 2500, wav: levelWav(8000, 1000), label: 'scene cta' },
        { startMs: 3000, wav: levelWav(8000, 500), label: 'scene late' },
      ],
    });
    expect(track.placed).toEqual([
      { label: 'scene hook', startSample: 0, samples: 48_000 },
      { label: 'scene cta', startSample: 120_000, samples: 24_000 },
      { label: 'scene late', startSample: 144_000, samples: 0 },
    ]);
    expect(track.warnings).toEqual([
      'The sound of scene hook is 1.50 s long, but its scene ends after 1.00 s: its last 0.50 s were cut.',
      'The sound of scene cta is 1.00 s long, but the video ends after 0.50 s: its last 0.50 s were cut.',
      'The sound of scene late starts after the video ends, so it was left out.',
    ]);
    const s = samplesOf(track.wav);
    // The cut is faded too: no click where the scene ends.
    expect(left(s, 47_999)).toBe(edge(8000));
    expect(left(s, 48_000)).toBe(0);
    expect(left(s, 143_999)).toBe(edge(8000));
  });

  it('mixes overlapping sounds, says they overlap, and clips (with a warning) only when too loud', () => {
    const track = buildSoundtrack({
      totalMs: 2000,
      segments: [
        { startMs: 0, wav: levelWav(10_000, 1000), label: 'voice-over' },
        { startMs: 500, wav: levelWav(5000, 1000), gain: 0.5, label: 'scene hook' },
      ],
    });
    expect(track.warnings).toEqual(['The sounds of voice-over and scene hook overlap for 0.50 s; they are mixed.']);
    const s = samplesOf(track.wav);
    expect(left(s, 12_000)).toBe(10_000);
    expect(left(s, 36_000)).toBe(12_500);
    expect(left(s, 60_000)).toBe(2500);

    const loud = buildSoundtrack({ totalMs: 1000, segments: [{ startMs: 0, wav: levelWav(30_000, 1000) }, { startMs: 0, wav: levelWav(30_000, 1000) }] });
    expect(loud.warnings.at(-1)).toMatch(/^The soundtrack is too loud in \d+ samples and was clipped there\./);
    expect(left(samplesOf(loud.wav), 24_000)).toBe(32_767);
  });

  it('gives the same bytes for the same segments, and refuses what it cannot use', () => {
    const segments = [{ startMs: 100, wav: levelWav(1234, 300) }];
    expect(buildSoundtrack({ totalMs: 1000, segments }).sha256).toBe(buildSoundtrack({ totalMs: 1000, segments }).sha256);
    expect(buildSoundtrack({ totalMs: 1000, segments: [] }).wav.length).toBe(44 + 48_000 * 4);

    const cd = encodeWav(new Int16Array(44_100 * 2), { sampleRate: 44_100 });
    expect(() => buildSoundtrack({ totalMs: 1000, segments: [{ startMs: 0, wav: cd, label: 'scene hook' }] })).toThrow(/The sound of scene hook is sampled at 44100 Hz\. Soundtrack segments must be 48 kHz/);
    expect(() => buildSoundtrack({ totalMs: 1000, segments: [{ startMs: 0, wav: Buffer.from('not a wav file') }] })).toThrow(MediaError);
    expect(() => buildSoundtrack({ totalMs: 0, segments: [] })).toThrow(ValidationError);
    expect(() => buildSoundtrack({ totalMs: 1000, segments: [{ startMs: -1, wav: cd }] })).toThrow(/segments\.0\.startMs/);
    expect(() => buildSoundtrack({ totalMs: 1000, segments: [{ startMs: 0, wav: cd, gain: 9 }] })).toThrow(/segments\.0\.gain/);
  });
});

/** A WAV written by hand: any format code, bit depth and data size field. */
function rawWav(o: { format: number; bits: number; channels: number; rate?: number; data: Uint8Array; dataSize?: number; extensible?: boolean }): Uint8Array {
  const fmtSize = o.extensible ? 40 : 16;
  const out = new Uint8Array(12 + 8 + fmtSize + 8 + o.data.length + (o.data.length % 2));
  const v = new DataView(out.buffer);
  const ascii = (at: number, t: string) => [...t].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  const rate = o.rate ?? RATE;
  ascii(0, 'RIFF');
  v.setUint32(4, out.length - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, fmtSize, true);
  v.setUint16(20, o.extensible ? 0xfffe : o.format, true);
  v.setUint16(22, o.channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, (rate * o.channels * o.bits) / 8, true);
  v.setUint16(32, (o.channels * o.bits) / 8, true);
  v.setUint16(34, o.bits, true);
  if (o.extensible) {
    v.setUint16(36, 22, true);
    v.setUint16(38, o.bits, true);
    v.setUint32(40, 3, true);
    v.setUint16(44, o.format, true); // first two bytes of the sub-format GUID
  }
  const data = 20 + fmtSize;
  ascii(data, 'data');
  v.setUint32(data + 4, o.dataSize ?? o.data.length, true);
  out.set(o.data, data + 8);
  return out;
}

describe('WAV reading', () => {
  it('reads integer PCM of 8, 16, 24 and 32 bits and 32-bit float, mono or stereo, also in the extensible format', () => {
    const pcm24 = new Uint8Array([0x00, 0x00, 0x40, 0x00, 0x00, 0xc0]); // +0.5, -0.5
    expect(readWav(rawWav({ format: 1, bits: 24, channels: 1, data: pcm24 })).channelData[0]).toEqual(new Float32Array([0.5, -0.5]));
    const pcm8 = new Uint8Array([192, 64]);
    expect(readWav(rawWav({ format: 1, bits: 8, channels: 1, data: pcm8 })).channelData[0]).toEqual(new Float32Array([0.5, -0.5]));
    const pcm32 = new Uint8Array(new Int32Array([1 << 30, -(1 << 30)]).buffer);
    expect(readWav(rawWav({ format: 1, bits: 32, channels: 1, data: pcm32 })).channelData[0]).toEqual(new Float32Array([0.5, -0.5]));
    const float = new Uint8Array(new Float32Array([0.25, -0.75, 0.5, 0]).buffer);
    const stereo = readWav(rawWav({ format: 3, bits: 32, channels: 2, data: float, extensible: true }));
    expect(stereo).toMatchObject({ channels: 2, frames: 2, encoding: 'float', durationMs: 2000 / RATE });
    expect(stereo.channelData).toEqual([new Float32Array([0.25, 0.5]), new Float32Array([-0.75, 0])]);
    // maxFrames decodes only the start.
    expect(readWav(rawWav({ format: 3, bits: 32, channels: 2, data: float }), { maxFrames: 1 }).channelData[1]).toEqual(new Float32Array([-0.75]));
  });

  it('reads a streamed WAV whose data size is unknown, and refuses formats it cannot play', () => {
    const data = new Uint8Array(new Int16Array([100, -100, 200, -200]).buffer);
    expect(wavInfo(rawWav({ format: 1, bits: 16, channels: 2, data, dataSize: 0xffffffff }))).toMatchObject({ frames: 2, dataBytes: 8 });
    expect(wavInfo(rawWav({ format: 1, bits: 16, channels: 2, data, dataSize: 0 }))).toMatchObject({ frames: 2 });
    expect(() => wavInfo(rawWav({ format: 2, bits: 4, channels: 1, data }))).toThrow(/sample format \(2\) is not PCM or float/);
    expect(() => wavInfo(rawWav({ format: 1, bits: 12, channels: 1, data }))).toThrow(/12-bit pcm samples are not supported/);
    expect(() => wavInfo(rawWav({ format: 1, bits: 16, channels: 6, data }))).toThrow(/it has 6 channels; use mono or stereo/);
    expect(() => wavInfo(Buffer.from('RIFF\0\0\0\0WAVE'))).toThrow(/has no format chunk/);
    expect(() => wavInfo(Buffer.from('ID3 not a wav at all'))).toThrow(/no RIFF\/WAVE header/);
  });
});
