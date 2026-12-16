import { createCanvas } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ValidationError } from '@/lib/errors';
import { assertUploadAllowed, buildSamplePlannerPdf, readImageSize, sniffFile } from '@/server/media';
import { briefDocx, sampleMp4 } from './helpers';

function tinyImage(mime: 'image/png' | 'image/jpeg' | 'image/webp'): Buffer {
  const canvas = createCanvas(6, 4);
  canvas.getContext('2d').fillRect(0, 0, 6, 4);
  return mime === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer(mime, 80);
}

const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([3, 0, 2, 0, 0, 0, 0, 0x3b])]);

describe('sniffFile', () => {
  it('recognizes each supported type from its bytes', async () => {
    const pdf = await buildSamplePlannerPdf();
    const cases: [string, Uint8Array, string, string][] = [
      ['pdf', pdf, 'application/pdf', 'pdf'],
      ['docx', briefDocx(), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
      ['png', tinyImage('image/png'), 'image/png', 'png'],
      ['jpeg', tinyImage('image/jpeg'), 'image/jpeg', 'jpg'],
      ['webp', tinyImage('image/webp'), 'image/webp', 'webp'],
      ['gif', GIF, 'image/gif', 'gif'],
      ['mp4', sampleMp4(), 'video/mp4', 'mp4'],
      ['zip', zipSync({ 'a.txt': strToU8('x') }), 'application/zip', 'zip'],
      ['html', Buffer.from('<!DOCTYPE html><html><head><title>x</title></head></html>'), 'text/html', 'html'],
      ['html', Buffer.from('\n  <html lang="en"><body>hi</body></html>'), 'text/html', 'html'],
      ['text', Buffer.from('Monday Map costs $12.\nSix pages.\n', 'utf8'), 'text/plain', 'txt'],
    ];
    for (const [kind, bytes, mime, ext] of cases) {
      expect(sniffFile(bytes), kind).toMatchObject({ kind, mime, ext });
    }
  });

  it('does not trust what a file claims to be', async () => {
    const pdf = await buildSamplePlannerPdf();
    // An executable renamed to .pdf, a legacy .doc, empty input, random bytes.
    expect(sniffFile(Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'latin1')).kind).toBe('unknown');
    expect(sniffFile(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]))).toMatchObject({ kind: 'unknown', detail: 'legacy Office file' });
    expect(sniffFile(new Uint8Array(0)).kind).toBe('unknown');
    expect(sniffFile(Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 0, 0, 7, 9])).kind).toBe('unknown');
    // A PDF with junk before the header is still a PDF, as readers treat it.
    expect(sniffFile(Buffer.concat([Buffer.alloc(20, 0x20), pdf])).kind).toBe('pdf');
    // A zip that is not a Word document stays a zip; a spreadsheet is named in the detail.
    expect(sniffFile(zipSync({ 'xl/workbook.xml': strToU8('<x/>') }))).toMatchObject({ kind: 'zip', detail: 'Excel workbook' });
    // A QuickTime movie is not accepted as MP4.
    expect(sniffFile(Buffer.from('\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  ', 'latin1')).kind).toBe('unknown');
  });

  it('reads image sizes from headers', () => {
    expect(readImageSize(tinyImage('image/png'))).toEqual({ kind: 'png', width: 6, height: 4 });
    expect(readImageSize(tinyImage('image/jpeg'))).toEqual({ kind: 'jpeg', width: 6, height: 4 });
    expect(readImageSize(tinyImage('image/webp'))).toEqual({ kind: 'webp', width: 6, height: 4 });
    expect(readImageSize(GIF)).toEqual({ kind: 'gif', width: 3, height: 2 });
    expect(readImageSize(Buffer.from('not an image'))).toBeNull();
  });
});

describe('assertUploadAllowed', () => {
  const rule = { allow: ['pdf', 'docx'] as const, maxBytes: 1024 * 1024 };

  it('accepts a file whose content and name agree', async () => {
    const pdf = await buildSamplePlannerPdf();
    expect(assertUploadAllowed(pdf, 'Monday Map.pdf', rule).kind).toBe('pdf');
    expect(assertUploadAllowed(pdf, 'MONDAY MAP.PDF', rule).kind).toBe('pdf');
    expect(assertUploadAllowed(briefDocx(), 'brief.docx', rule).kind).toBe('docx');
    expect(assertUploadAllowed(tinyImage('image/jpeg'), 'photo.jpeg', { allow: ['jpeg', 'png'], maxBytes: 1024 }).kind).toBe('jpeg');
  });

  it('refuses a file whose content and extension disagree', async () => {
    const pdf = await buildSamplePlannerPdf();
    expect(() => assertUploadAllowed(pdf, 'Monday Map.docx', rule)).toThrow(ValidationError);
    expect(() => assertUploadAllowed(pdf, 'Monday Map.docx', rule)).toThrow(/ends in \.docx, but the content is a PDF/);
    expect(() => assertUploadAllowed(pdf, 'Monday Map', rule)).toThrow(/no extension/);
  });

  it('refuses a type that is not allowed, whatever the name says', () => {
    const html = Buffer.from('<html><body>I am HTML renamed to .pdf</body></html>');
    expect(() => assertUploadAllowed(html, 'planner.pdf', rule)).toThrow(/This file is an HTML page\. This upload accepts PDF or DOCX\./);
    const exe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'latin1');
    expect(() => assertUploadAllowed(exe, 'planner.pdf', rule)).toThrow(/does not recognize/);
    const doc = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(() => assertUploadAllowed(doc, 'old.doc', rule)).toThrow(/Save it as \.docx or PDF/);
  });

  it('refuses empty and oversized files with the numbers in the message', async () => {
    const pdf = await buildSamplePlannerPdf();
    expect(() => assertUploadAllowed(new Uint8Array(0), 'empty.pdf', rule)).toThrow(/empty/);
    try {
      assertUploadAllowed(pdf, 'Monday Map.pdf', { allow: ['pdf'], maxBytes: 10 * 1024 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toMatch(/The file is \d+ KB\. The limit for this upload is 10 KB\./);
      expect((error as ValidationError).detail).toMatchObject({ reason: 'too_large', maxBytes: 10240 });
    }
  });
});
