/**
 * MP4 facts read straight from the container, with no ffprobe and no FFmpeg: box order, edit
 * lists, track types, H.264 profile, level, pixel format and color tags (from the SPS), frame
 * count and rate (from the sample tables), keyframe spacing and the audio format.
 *
 * It answers "is this the file the platforms accept?" for any MP4 bytes, including the
 * simulator's clip on a machine that has no FFmpeg at all.
 */
import { MediaError } from '../errors';

export interface VideoProbe {
  container: {
    /** Major brand from the `ftyp` box, for example "isom". */
    brand: string;
    /** True when the index (`moov`) comes before the media data (`mdat`): playable while downloading. */
    moovBeforeMdat: boolean;
    /** True when any track carries an edit list (`edts`/`elst`). Instagram's spec forbids them. */
    hasEditList: boolean;
    byteSize: number;
  };
  durationMs: number;
  video?: {
    /** "h264" for avc1/avc3 sample entries; otherwise the four-character code. */
    codec: string;
    profile?: string;
    /** "4.0", "4.2", … */
    level?: string;
    /** "yuv420p" and friends, from the SPS chroma format and bit depth. */
    pixelFormat?: string;
    width: number;
    height: number;
    /** Nominal frame rate: the rate of the frame duration that almost every frame has. */
    fps: number;
    /** Frames divided by track length. Slightly under `fps` when the first frame is held (see below). */
    averageFps: number;
    frameCount: number;
    /**
     * True when all frames have the same duration, allowing one exception. Without an edit list
     * the muxer holds the first frame for the length of the audio encoder's start-up delay
     * (about 21 ms for AAC at 48 kHz) so that picture and sound stay aligned.
     */
    constantFrameRate: boolean;
    /** True when frames are stored out of display order (a `ctts` table with offsets). */
    hasBFrames: boolean;
    keyframeCount: number;
    /** Largest distance between keyframes, in frames. */
    maxKeyframeInterval: number;
    durationMs: number;
    color?: { primaries: string; transfer: string; matrix: string; range: 'tv' | 'pc' };
  };
  audio?: {
    /** "aac" for mp4a sample entries; otherwise the four-character code. */
    codec: string;
    sampleRate: number;
    channels: number;
    durationMs: number;
  };
}

interface Box {
  type: string;
  /** Offset of the payload. */
  start: number;
  /** End of the box (exclusive). */
  end: number;
  /** Offset of the box header. */
  at: number;
}

class Reader {
  constructor(readonly b: Uint8Array) {}

  u8(o: number): number {
    return this.b[o] ?? 0;
  }

  u16(o: number): number {
    return (this.u8(o) << 8) | this.u8(o + 1);
  }

  u32(o: number): number {
    return ((this.u8(o) << 24) | (this.u8(o + 1) << 16) | (this.u8(o + 2) << 8) | this.u8(o + 3)) >>> 0;
  }

  u64(o: number): number {
    return this.u32(o) * 2 ** 32 + this.u32(o + 4);
  }

  fourcc(o: number): string {
    return String.fromCharCode(this.u8(o), this.u8(o + 1), this.u8(o + 2), this.u8(o + 3));
  }

  boxes(start: number, end: number): Box[] {
    const out: Box[] = [];
    let pos = start;
    while (pos + 8 <= end && out.length < 10_000) {
      let size = this.u32(pos);
      const type = this.fourcc(pos + 4);
      let header = 8;
      if (size === 1) {
        size = this.u64(pos + 8);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      out.push({ type, start: pos + header, end: pos + size, at: pos });
      pos += size;
    }
    return out;
  }

  child(parent: Box, type: string): Box | undefined {
    return this.boxes(parent.start, parent.end).find((box) => box.type === type);
  }
}

/** Bit reader over an H.264 RBSP (emulation-prevention bytes already removed). */
class Bits {
  private pos = 0;

  constructor(private readonly b: Uint8Array) {}

  bit(): number {
    const byte = this.b[this.pos >> 3] ?? 0;
    const value = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return value;
  }

  bits(n: number): number {
    let value = 0;
    for (let i = 0; i < n; i++) value = value * 2 + this.bit();
    return value;
  }

  /** Unsigned Exp-Golomb. */
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 32) zeros++;
    return zeros === 0 ? 0 : 2 ** zeros - 1 + this.bits(zeros);
  }

  /** Signed Exp-Golomb. */
  se(): number {
    const k = this.ue();
    return k % 2 === 0 ? -(k / 2) : (k + 1) / 2;
  }
}

const PROFILES: Record<number, string> = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4 Predictive' };
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const PRIMARIES: Record<number, string> = { 1: 'bt709', 2: 'unspecified', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020' };
const TRANSFERS: Record<number, string> = { 1: 'bt709', 2: 'unspecified', 6: 'smpte170m', 13: 'srgb', 16: 'smpte2084', 18: 'arib-std-b67' };
const MATRICES: Record<number, string> = { 0: 'rgb', 1: 'bt709', 2: 'unspecified', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020nc' };

interface SpsFacts {
  profile: string;
  level: string;
  pixelFormat: string;
  color?: { primaries: string; transfer: string; matrix: string; range: 'tv' | 'pc' };
}

function parseSps(nal: Uint8Array): SpsFacts | null {
  if (nal.length < 4) return null;
  // Drop the emulation-prevention byte in every 00 00 03 sequence.
  const rbsp: number[] = [];
  for (let i = 1; i < nal.length; i++) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    rbsp.push(nal[i]!);
  }
  const r = new Bits(Uint8Array.from(rbsp));
  const profileIdc = r.bits(8);
  r.bits(8); // constraint flags
  const levelIdc = r.bits(8);
  r.ue(); // seq_parameter_set_id
  let chroma = 1;
  let depth = 8;
  if (HIGH_PROFILES.has(profileIdc)) {
    chroma = r.ue();
    if (chroma === 3) r.bit();
    depth = r.ue() + 8;
    r.ue(); // bit_depth_chroma_minus8
    r.bit(); // qpprime_y_zero_transform_bypass_flag
    if (r.bit()) {
      // seq_scaling_matrix_present_flag: skip the lists.
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
        if (!r.bit()) continue;
        let last = 8;
        let next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) {
    r.ue();
  } else if (pocType === 1) {
    r.bit();
    r.se();
    r.se();
    const cycle = r.ue();
    for (let i = 0; i < Math.min(cycle, 255); i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.bit(); // gaps_in_frame_num_value_allowed_flag
  r.ue(); // pic_width_in_mbs_minus1
  r.ue(); // pic_height_in_map_units_minus1
  if (!r.bit()) r.bit(); // frame_mbs_only_flag, mb_adaptive_frame_field_flag
  r.bit(); // direct_8x8_inference_flag
  if (r.bit()) {
    // frame cropping
    r.ue();
    r.ue();
    r.ue();
    r.ue();
  }

  const subsampling = chroma === 0 ? 'gray' : chroma === 1 ? 'yuv420p' : chroma === 2 ? 'yuv422p' : 'yuv444p';
  const facts: SpsFacts = {
    profile: PROFILES[profileIdc] ?? `profile ${profileIdc}`,
    level: (levelIdc / 10).toFixed(1),
    pixelFormat: depth === 8 ? subsampling : `${subsampling}${depth}le`,
  };

  if (r.bit()) {
    // VUI parameters
    if (r.bit()) {
      // aspect_ratio_info
      if (r.bits(8) === 255) r.bits(32);
    }
    if (r.bit()) r.bit(); // overscan
    if (r.bit()) {
      // video_signal_type
      r.bits(3);
      const fullRange = r.bit() === 1;
      let primaries = 2;
      let transfer = 2;
      let matrix = 2;
      if (r.bit()) {
        primaries = r.bits(8);
        transfer = r.bits(8);
        matrix = r.bits(8);
      }
      facts.color = {
        primaries: PRIMARIES[primaries] ?? String(primaries),
        transfer: TRANSFERS[transfer] ?? String(transfer),
        matrix: MATRICES[matrix] ?? String(matrix),
        range: fullRange ? 'pc' : 'tv',
      };
    }
  }
  return facts;
}

interface TrackFacts {
  handler: string;
  timescale: number;
  duration: number;
  width: number;
  height: number;
  hasEditList: boolean;
  format: string;
  sps?: SpsFacts | null;
  colr?: { primaries: string; transfer: string; matrix: string; range: 'tv' | 'pc' };
  sampleCount: number;
  sttsDuration: number;
  /** Sample duration → number of samples with that duration. */
  deltas: Map<number, number>;
  hasCtts: boolean;
  syncSamples: number[] | null;
  sampleRate: number;
  channels: number;
}

function readTrack(r: Reader, trak: Box): TrackFacts | null {
  const mdia = r.child(trak, 'mdia');
  const tkhd = r.child(trak, 'tkhd');
  if (!mdia || !tkhd) return null;
  const mdhd = r.child(mdia, 'mdhd');
  const hdlr = r.child(mdia, 'hdlr');
  const stbl = (() => {
    const minf = r.child(mdia, 'minf');
    return minf ? r.child(minf, 'stbl') : undefined;
  })();
  if (!mdhd || !hdlr || !stbl) return null;

  const v1 = r.u8(mdhd.start) === 1;
  const timescale = r.u32(mdhd.start + (v1 ? 20 : 12));
  const duration = v1 ? r.u64(mdhd.start + 24) : r.u32(mdhd.start + 16);
  const edts = r.child(trak, 'edts');

  const track: TrackFacts = {
    handler: r.fourcc(hdlr.start + 8),
    timescale,
    duration,
    // Width and height are the last two 16.16 fixed-point fields of tkhd.
    width: r.u32(tkhd.end - 8) >>> 16,
    height: r.u32(tkhd.end - 4) >>> 16,
    hasEditList: Boolean(edts && r.child(edts, 'elst')),
    format: '',
    sampleCount: 0,
    sttsDuration: 0,
    deltas: new Map(),
    hasCtts: false,
    syncSamples: null,
    sampleRate: 0,
    channels: 0,
  };

  for (const box of r.boxes(stbl.start, stbl.end)) {
    if (box.type === 'stsd' && r.u32(box.start + 4) > 0) {
      const entry = box.start + 8;
      const entryEnd = Math.min(box.end, entry + r.u32(entry));
      track.format = r.fourcc(entry + 4);
      if (track.handler === 'vide') {
        track.width = r.u16(entry + 32) || track.width;
        track.height = r.u16(entry + 34) || track.height;
        for (const child of r.boxes(entry + 86, entryEnd)) {
          if (child.type === 'avcC') {
            const spsCount = r.u8(child.start + 5) & 0x1f;
            if (spsCount > 0) {
              const length = r.u16(child.start + 6);
              track.sps = parseSps(r.b.subarray(child.start + 8, child.start + 8 + length));
            }
          } else if (child.type === 'colr' && r.fourcc(child.start) === 'nclx') {
            track.colr = {
              primaries: PRIMARIES[r.u16(child.start + 4)] ?? String(r.u16(child.start + 4)),
              transfer: TRANSFERS[r.u16(child.start + 6)] ?? String(r.u16(child.start + 6)),
              matrix: MATRICES[r.u16(child.start + 8)] ?? String(r.u16(child.start + 8)),
              range: r.u8(child.start + 10) & 0x80 ? 'pc' : 'tv',
            };
          }
        }
      } else if (track.handler === 'soun') {
        track.channels = r.u16(entry + 24);
        track.sampleRate = r.u32(entry + 32) >>> 16;
      }
    } else if (box.type === 'stts') {
      const count = r.u32(box.start + 4);
      for (let i = 0; i < count && box.start + 16 + i * 8 <= box.end; i++) {
        const samples = r.u32(box.start + 8 + i * 8);
        const delta = r.u32(box.start + 12 + i * 8);
        track.sampleCount += samples;
        track.sttsDuration += samples * delta;
        track.deltas.set(delta, (track.deltas.get(delta) ?? 0) + samples);
      }
    } else if (box.type === 'ctts') {
      const count = r.u32(box.start + 4);
      for (let i = 0; i < count && box.start + 16 + i * 8 <= box.end; i++) {
        if (r.u32(box.start + 12 + i * 8) !== 0) track.hasCtts = true;
      }
    } else if (box.type === 'stss') {
      const count = r.u32(box.start + 4);
      track.syncSamples = [];
      for (let i = 0; i < count && box.start + 12 + i * 4 <= box.end; i++) track.syncSamples.push(r.u32(box.start + 8 + i * 4));
    }
  }
  return track;
}

const toMs = (units: number, timescale: number): number => (timescale > 0 ? Math.round((units * 1000) / timescale) : 0);

/**
 * Read container facts from MP4 bytes. Throws MediaError `unreadable` when the bytes are not an
 * MP4 with a readable index.
 */
export function probeVideo(bytes: Uint8Array): VideoProbe {
  const r = new Reader(bytes);
  const top = r.boxes(0, bytes.length);
  const ftyp = top.find((box) => box.type === 'ftyp');
  const moov = top.find((box) => box.type === 'moov');
  const mdat = top.find((box) => box.type === 'mdat');
  if (!ftyp || !moov) throw new MediaError('unreadable', 'This file is not an MP4 video, or its index is missing.');

  const mvhd = r.child(moov, 'mvhd');
  let durationMs = 0;
  if (mvhd) {
    const v1 = r.u8(mvhd.start) === 1;
    durationMs = toMs(v1 ? r.u64(mvhd.start + 24) : r.u32(mvhd.start + 16), r.u32(mvhd.start + (v1 ? 20 : 12)));
  }

  const tracks = r
    .boxes(moov.start, moov.end)
    .filter((box) => box.type === 'trak')
    .map((trak) => readTrack(r, trak))
    .filter((track): track is TrackFacts => track !== null);

  const probe: VideoProbe = {
    container: {
      brand: r.fourcc(ftyp.start).trim(),
      moovBeforeMdat: mdat ? moov.at < mdat.at : true,
      hasEditList: tracks.some((track) => track.hasEditList),
      byteSize: bytes.length,
    },
    durationMs,
  };

  const video = tracks.find((track) => track.handler === 'vide');
  if (video) {
    const trackMs = toMs(video.sttsDuration || video.duration, video.timescale);
    const sync = video.syncSamples;
    let maxInterval = sync ? 0 : 1;
    if (sync) {
      for (let i = 1; i < sync.length; i++) maxInterval = Math.max(maxInterval, sync[i]! - sync[i - 1]!);
      const last = sync[sync.length - 1];
      if (last !== undefined) maxInterval = Math.max(maxInterval, video.sampleCount - last + 1);
    }
    const color = video.sps?.color ?? video.colr;
    let usualDelta = 0;
    let usualCount = 0;
    for (const [delta, samples] of video.deltas) {
      if (samples > usualCount) {
        usualDelta = delta;
        usualCount = samples;
      }
    }
    const round3 = (n: number): number => Math.round(n * 1000) / 1000;
    probe.video = {
      codec: video.format === 'avc1' || video.format === 'avc3' ? 'h264' : video.format,
      ...(video.sps ? { profile: video.sps.profile, level: video.sps.level, pixelFormat: video.sps.pixelFormat } : {}),
      width: video.width,
      height: video.height,
      fps: usualDelta > 0 ? round3(video.timescale / usualDelta) : 0,
      averageFps: video.sttsDuration > 0 ? round3((video.sampleCount * video.timescale) / video.sttsDuration) : 0,
      frameCount: video.sampleCount,
      constantFrameRate: video.sampleCount - usualCount <= 1,
      hasBFrames: video.hasCtts,
      // No sync table means every sample is a keyframe.
      keyframeCount: sync ? sync.length : video.sampleCount,
      maxKeyframeInterval: maxInterval,
      durationMs: trackMs,
      ...(color ? { color } : {}),
    };
  }
  const audio = tracks.find((track) => track.handler === 'soun');
  if (audio) {
    probe.audio = {
      codec: audio.format === 'mp4a' ? 'aac' : audio.format,
      sampleRate: audio.sampleRate || audio.timescale,
      channels: audio.channels,
      durationMs: toMs(audio.sttsDuration || audio.duration, audio.timescale),
    };
  }
  return probe;
}
