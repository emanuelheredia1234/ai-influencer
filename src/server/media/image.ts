/**
 * Image facts read from headers, and cropping. Dimensions are read without decoding so an
 * oversized image is refused before any pixel memory is allocated.
 */
import type { RelRect } from '@/db/types';
import { MediaError } from './errors';
import { sniffFile } from './sniff';

export interface ImageSize {
  kind: 'png' | 'jpeg' | 'webp' | 'gif';
  width: number;
  height: number;
}

/** Decoding is refused above this many pixels (a 6000 x 6000 image is about 144 MB of RGBA). */
export const MAX_IMAGE_PIXELS = 36_000_000;
export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

const u16be = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!;
const u16le = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u24le = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
const u32be = (b: Uint8Array, o: number): number => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let pos = 2;
  while (pos + 9 < b.length) {
    if (b[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = b[pos + 1]!;
    if (marker === 0xff) {
      pos++;
      continue;
    }
    // Start-of-frame markers carry the size; C4, C8 and CC are not frame headers.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16be(b, pos + 5), width: u16be(b, pos + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    pos += 2 + u16be(b, pos + 2);
  }
  return null;
}

function webpSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 30) return null;
  const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
  if (chunk === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  if (chunk === 'VP8 ') return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  if (chunk === 'VP8L') {
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** Width and height of a PNG, JPEG, WebP or GIF, or null when the bytes are something else. */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  const kind = sniffFile(bytes.subarray(0, 64)).kind;
  if (kind !== 'png' && kind !== 'jpeg' && kind !== 'webp' && kind !== 'gif') return null;
  let size: { width: number; height: number } | null = null;
  if (kind === 'png') size = bytes.length >= 24 ? { width: u32be(bytes, 16), height: u32be(bytes, 20) } : null;
  else if (kind === 'jpeg') size = jpegSize(bytes);
  else if (kind === 'webp') size = webpSize(bytes);
  else size = bytes.length >= 10 ? { width: u16le(bytes, 6), height: u16le(bytes, 8) } : null;
  if (!size || size.width < 1 || size.height < 1) return null;
  return { kind, ...size };
}

/**
 * Check that bytes are an image the canvas can decode within the pixel budget. Returns its
 * size. Used before every decode of caller-supplied image bytes.
 */
export function assertDecodableImage(bytes: Uint8Array, label = 'The image'): ImageSize {
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new MediaError('too_large', `${label} is ${Math.round(bytes.length / (1024 * 1024))} MB. The limit is ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`);
  }
  const size = readImageSize(bytes);
  if (!size || size.kind === 'gif') throw new MediaError('unreadable', `${label} is not a PNG, JPEG or WebP image.`);
  if (size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new MediaError('too_large', `${label} is ${size.width} x ${size.height} pixels, which is over the limit of ${MAX_IMAGE_PIXELS / 1_000_000} megapixels.`);
  }
  return size;
}

export interface CroppedImage {
  png: Buffer;
  width: number;
  height: number;
}

/**
 * Crop an image to a relative rectangle (fractions of its width and height, origin top-left)
 * and return a PNG. `rect` values outside 0..1 are clamped to the image. `maxWidth` scales the
 * result down; it never scales up.
 */
export async function cropImage(image: Uint8Array, rect: RelRect, opts: { maxWidth?: number } = {}): Promise<CroppedImage> {
  const source = assertDecodableImage(image);
  const values = [rect.x, rect.y, rect.w, rect.h];
  if (!values.every((v) => Number.isFinite(v)) || rect.w <= 0 || rect.h <= 0) {
    throw new MediaError('unreadable', 'The crop rectangle needs a width and a height greater than zero.');
  }
  const x0 = Math.min(1, Math.max(0, rect.x));
  const y0 = Math.min(1, Math.max(0, rect.y));
  const x1 = Math.min(1, Math.max(0, rect.x + rect.w));
  const y1 = Math.min(1, Math.max(0, rect.y + rect.h));
  const sx = Math.floor(x0 * source.width);
  const sy = Math.floor(y0 * source.height);
  const sw = Math.ceil(x1 * source.width) - sx;
  const sh = Math.ceil(y1 * source.height) - sy;
  if (sw < 1 || sh < 1) throw new MediaError('unreadable', 'The crop rectangle is outside the image.');

  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  let decoded;
  try {
    decoded = await loadImage(Buffer.from(image.buffer, image.byteOffset, image.byteLength));
  } catch {
    throw new MediaError('unreadable', 'The image could not be decoded.');
  }
  const scale = opts.maxWidth && opts.maxWidth > 0 && sw > opts.maxWidth ? opts.maxWidth / sw : 1;
  const width = Math.max(1, Math.round(sw * scale));
  const height = Math.max(1, Math.round(sh * scale));
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  g.drawImage(decoded, sx, sy, sw, sh, 0, 0, width, height);
  return { png: await canvas.encode('png'), width, height };
}
