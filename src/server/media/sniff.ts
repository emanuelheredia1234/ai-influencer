/**
 * File type detection from magic bytes, and the upload gate built on it (ARCHITECTURE §11).
 * The browser-supplied MIME type is never consulted, and the file name is only compared with
 * what the bytes say.
 */
import { unzipSync } from 'fflate';
import { ValidationError } from '@/lib/errors';
import { scanUpload } from './scan';

export type FileKind =
  | 'pdf'
  | 'docx'
  | 'png'
  | 'jpeg'
  | 'webp'
  | 'gif'
  | 'mp4'
  | 'zip'
  | 'html'
  | 'text'
  | 'unknown';

export interface SniffResult {
  kind: FileKind;
  mime: string;
  /** Canonical extension without the dot; empty for `unknown`. */
  ext: string;
  /** Extra detail for messages: PDF version, MP4 brand, "legacy Office file", … */
  detail?: string;
}

const UNKNOWN: SniffResult = { kind: 'unknown', mime: 'application/octet-stream', ext: '' };

function latin1(b: Uint8Array, start: number, length: number): string {
  const end = Math.min(b.length, start + length);
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(b[i]!);
  return out;
}

function startsWith(b: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((value, i) => b[offset + i] === value);
}

/** True when the sample decodes as UTF-8 (or UTF-16 with a BOM) and has no control bytes. */
function looksLikeText(b: Uint8Array): boolean {
  if (b.length === 0) return false;
  if (startsWith(b, [0xff, 0xfe]) || startsWith(b, [0xfe, 0xff])) return true;
  const sample = b.subarray(0, 8192);
  for (const byte of sample) {
    // NUL and other C0 controls except tab, LF, FF, CR and ESC never appear in plain text.
    if (byte < 0x09 || (byte > 0x0d && byte < 0x1b) || byte === 0x7f) return false;
  }
  try {
    // Streaming mode: a multi-byte character cut off at the end of the sample is not an error.
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.length < b.length });
    return true;
  } catch {
    return false;
  }
}

/**
 * Identify a file by its first bytes. DOCX detection reads the zip directory, which sits at
 * the end of the file, so pass the whole file when a DOCX is possible.
 */
export function sniffFile(input: Uint8Array): SniffResult {
  const b = input;
  if (b.length < 4) return looksLikeText(b) ? { kind: 'text', mime: 'text/plain', ext: 'txt' } : UNKNOWN;

  // "%PDF-" normally starts the file; readers tolerate junk within the first 1024 bytes.
  const head = latin1(b, 0, 1024);
  const pdfAt = head.indexOf('%PDF-');
  if (pdfAt >= 0) return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf', detail: head.slice(pdfAt, pdfAt + 8) };

  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'png', mime: 'image/png', ext: 'png' };
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { kind: 'jpeg', mime: 'image/jpeg', ext: 'jpg' };
  const six = latin1(b, 0, 6);
  if (six === 'GIF87a' || six === 'GIF89a') return { kind: 'gif', mime: 'image/gif', ext: 'gif' };
  if (latin1(b, 0, 4) === 'RIFF' && latin1(b, 8, 4) === 'WEBP') return { kind: 'webp', mime: 'image/webp', ext: 'webp' };

  // ISO base media: [4-byte box size]["ftyp"][major brand].
  if (b.length >= 12 && latin1(b, 4, 4) === 'ftyp') {
    const brand = latin1(b, 8, 4);
    if (brand === 'qt  ') return { ...UNKNOWN, detail: 'QuickTime movie' };
    if (/^(heic|heix|mif1|msf1|avif|avis)$/.test(brand)) return { ...UNKNOWN, detail: `${brand.trim()} image` };
    return { kind: 'mp4', mime: 'video/mp4', ext: 'mp4', detail: brand.trim() };
  }

  // Zip container. A DOCX is a zip that holds word/document.xml and [Content_Types].xml.
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04]) || startsWith(b, [0x50, 0x4b, 0x05, 0x06])) {
    try {
      // The filter returns false for every entry: names are listed, nothing is inflated.
      const names: string[] = [];
      unzipSync(b, {
        filter: (file) => {
          names.push(file.name);
          return false;
        },
      });
      if (names.includes('word/document.xml') && names.includes('[Content_Types].xml')) {
        return {
          kind: 'docx',
          mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          ext: 'docx',
        };
      }
      const office = names.includes('xl/workbook.xml') ? 'Excel workbook' : names.includes('ppt/presentation.xml') ? 'PowerPoint file' : undefined;
      return { kind: 'zip', mime: 'application/zip', ext: 'zip', detail: office ?? `${names.length} entries` };
    } catch {
      return { kind: 'zip', mime: 'application/zip', ext: 'zip', detail: 'unreadable directory' };
    }
  }

  // Legacy .doc / .xls / .ppt (OLE2 compound file).
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return { ...UNKNOWN, detail: 'legacy Office file' };

  const text = (startsWith(b, [0xef, 0xbb, 0xbf]) ? head.slice(3) : head).trimStart().slice(0, 512).toLowerCase();
  if (text.startsWith('<!doctype html') || text.startsWith('<html') || /<(head|body|title)[\s>]/.test(text)) {
    return { kind: 'html', mime: 'text/html', ext: 'html' };
  }
  if (looksLikeText(b)) return { kind: 'text', mime: 'text/plain', ext: 'txt' };
  return UNKNOWN;
}

/** File extensions accepted for each detected kind (lowercase, without the dot). */
const EXTENSIONS: Record<Exclude<FileKind, 'unknown'>, string[]> = {
  pdf: ['pdf'],
  docx: ['docx'],
  png: ['png'],
  jpeg: ['jpg', 'jpeg'],
  webp: ['webp'],
  gif: ['gif'],
  mp4: ['mp4', 'm4v'],
  zip: ['zip'],
  html: ['html', 'htm'],
  text: ['txt', 'md', 'markdown', 'text', 'csv'],
};

const KIND_LABEL: Record<FileKind, string> = {
  pdf: 'a PDF',
  docx: 'a Word document (.docx)',
  png: 'a PNG image',
  jpeg: 'a JPEG image',
  webp: 'a WebP image',
  gif: 'a GIF image',
  mp4: 'an MP4 video',
  zip: 'a zip archive',
  html: 'an HTML page',
  text: 'plain text',
  unknown: 'a file type the studio does not recognize',
};

export interface UploadRule {
  /** Kinds this upload field accepts. */
  allow: readonly Exclude<FileKind, 'unknown'>[];
  maxBytes: number;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

function extensionOf(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

function listKinds(kinds: readonly FileKind[]): string {
  const names = kinds.map((k) => (k === 'jpeg' ? 'JPEG' : k === 'text' ? 'plain text' : k.toUpperCase()));
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/**
 * Gate for every upload: size cap, magic-byte type, agreement between the bytes and the file
 * name's extension, and a content scan (scan.ts: malware test signature, active PDF/DOCX
 * content). Returns what the bytes are; throws a ValidationError that can be shown to the
 * person who chose the file.
 */
export function assertUploadAllowed(bytes: Uint8Array, filename: string, rule: UploadRule): SniffResult {
  if (bytes.length === 0) throw new ValidationError('The file is empty. Choose a file that has content.', { reason: 'empty' });
  if (bytes.length > rule.maxBytes) {
    throw new ValidationError(
      `The file is ${formatBytes(bytes.length)}. The limit for this upload is ${formatBytes(rule.maxBytes)}.`,
      { reason: 'too_large', byteSize: bytes.length, maxBytes: rule.maxBytes },
    );
  }

  const sniffed = sniffFile(bytes);
  const allowed = rule.allow as readonly FileKind[];
  if (sniffed.kind === 'unknown' || !allowed.includes(sniffed.kind)) {
    const what = sniffed.kind === 'unknown' && sniffed.detail ? `a ${sniffed.detail}` : KIND_LABEL[sniffed.kind];
    const hint = sniffed.detail === 'legacy Office file' ? ' Save it as .docx or PDF and upload it again.' : '';
    throw new ValidationError(`This file is ${what}. This upload accepts ${listKinds(rule.allow)}.${hint}`, {
      reason: 'type_not_allowed',
      detected: sniffed.kind,
    });
  }

  const ext = extensionOf(filename);
  if (!ext) {
    throw new ValidationError(`The file name has no extension. Rename it to end in .${sniffed.ext} and upload it again.`, {
      reason: 'extension_missing',
      detected: sniffed.kind,
    });
  }
  if (!EXTENSIONS[sniffed.kind].includes(ext)) {
    throw new ValidationError(
      `The file name ends in .${ext}, but the content is ${KIND_LABEL[sniffed.kind]}. Rename it to .${sniffed.ext} or upload the right file.`,
      { reason: 'extension_mismatch', detected: sniffed.kind, extension: ext },
    );
  }
  const finding = scanUpload(bytes, sniffed.kind);
  if (finding) {
    throw new ValidationError(`This file was refused: it contains ${finding.what}. Upload a copy without it (for a PDF, print it to a new PDF).`, {
      reason: finding.reason,
      detected: sniffed.kind,
    });
  }
  return sniffed;
}
