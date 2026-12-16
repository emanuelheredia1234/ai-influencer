/**
 * Content scan of uploads (REQUIREMENTS R5: "validate file type and size, scan uploads").
 * Static and in-process: it refuses known test malware signatures and active content that a
 * buyer's or owner's viewer could run, before the file is stored or parsed.
 *
 * - Any file: the EICAR anti-virus test signature.
 * - PDF: JavaScript (/JavaScript, /JS), launch actions (/Launch), embedded files
 *   (/EmbeddedFile) and rich media. Names are compared after #xx unescaping, and compressed
 *   (FlateDecode) streams are inflated within a byte budget, so object streams are scanned too.
 * - DOCX: macro projects (vbaProject.bin), ActiveX controls and embedded OLE objects.
 *
 * It is not an anti-virus engine. A deployment that needs one can add it in front of the upload.
 */
import { inflateSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import type { FileKind } from './sniff';

export interface ScanFinding {
  reason: 'malware_signature' | 'active_content';
  /** What was found, for the message shown to the person who chose the file. */
  what: string;
}

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
/** Most inflated bytes the PDF scan reads across all streams of one file. */
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

/** PDF name tokens with `#xx` escapes resolved (`/Java#53cript` is `/JavaScript`). */
function unescapeNames(text: string): string {
  return text.replace(/\/[^\s/<>[\](){}%]+/g, (name) => name.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
}

const PDF_ACTIVE: { re: RegExp; what: string }[] = [
  { re: /\/JavaScript(?![A-Za-z0-9])/, what: 'JavaScript' },
  { re: /\/JS(?![A-Za-z0-9])/, what: 'JavaScript' },
  { re: /\/Launch(?![A-Za-z0-9])/, what: 'a launch action' },
  { re: /\/EmbeddedFiles?(?![A-Za-z0-9])/, what: 'an embedded file' },
  { re: /\/RichMedia(?![A-Za-z0-9])/, what: 'rich media' },
];

function pdfActive(text: string): string | null {
  const names = unescapeNames(text);
  return PDF_ACTIVE.find((p) => p.re.test(names))?.what ?? null;
}

/** The decompressed FlateDecode streams of a PDF, as text, within the byte budget. */
function inflatedPdfStreams(bytes: Uint8Array, raw: string): string[] {
  const out: string[] = [];
  let budget = MAX_INFLATED_BYTES;
  const re = /\/FlateDecode[\s\S]{0,400}?stream\r?\n/g;
  for (let m = re.exec(raw); m && budget > 0; m = re.exec(raw)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    try {
      // Bounded: a stream that inflates past the budget (a compression bomb) throws here.
      const inflated = inflateSync(bytes.subarray(start, end), { maxOutputLength: budget });
      budget -= inflated.length;
      out.push(latin1(inflated));
    } catch (error) {
      if (error instanceof RangeError) break;
      // A stream that does not inflate cannot be run by a viewer either.
    }
  }
  return out;
}

function scanPdf(bytes: Uint8Array): ScanFinding | null {
  const raw = latin1(bytes);
  const found = pdfActive(raw) ?? inflatedPdfStreams(bytes, raw).map(pdfActive).find(Boolean) ?? null;
  return found ? { reason: 'active_content', what: `${found} in the PDF` } : null;
}

const DOCX_ACTIVE: { re: RegExp; what: string }[] = [
  { re: /(^|\/)vbaProject\.bin$/i, what: 'macros' },
  { re: /(^|\/)activeX\//i, what: 'ActiveX controls' },
  { re: /(^|\/)embeddings\/[^/]*\.(bin|exe|dll|js|vbs|ps1|bat|cmd|scr)$/i, what: 'an embedded program' },
];

function scanDocx(bytes: Uint8Array): ScanFinding | null {
  let names: string[];
  try {
    // Only the entry names are needed: the filter keeps every entry from being inflated.
    names = [];
    unzipSync(bytes, {
      filter: (file) => {
        names.push(file.name);
        return false;
      },
    });
  } catch {
    return null; // Not a readable zip: the DOCX parser refuses it later.
  }
  for (const name of names) {
    const hit = DOCX_ACTIVE.find((p) => p.re.test(name));
    if (hit) return { reason: 'active_content', what: `${hit.what} in the document` };
  }
  return null;
}

/** Scan an upload whose type is already known. Returns what was found, or null when clean. */
export function scanUpload(bytes: Uint8Array, kind: FileKind): ScanFinding | null {
  if (latin1(bytes).includes(EICAR)) {
    return { reason: 'malware_signature', what: 'a known malware test signature' };
  }
  if (kind === 'pdf') return scanPdf(bytes);
  if (kind === 'docx') return scanDocx(bytes);
  return null;
}
