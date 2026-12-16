/**
 * Upload content scan (REQUIREMENTS R5): active PDF content hidden behind name escapes or in a
 * compressed object stream, and DOCX macros, are refused; ordinary files pass.
 */
import { deflateSync } from 'node:zlib';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { assertUploadAllowed, buildSamplePlannerPdf, scanUpload } from '@/server/media';
import { briefDocx } from './helpers';

const RULE = { allow: ['pdf', 'docx', 'text'] as ('pdf' | 'docx' | 'text')[], maxBytes: 25 * 1024 * 1024 };

function pdfWith(objects: string[], streams: Uint8Array[] = []): Uint8Array {
  const parts: Uint8Array[] = [strToU8(`%PDF-1.7\n${objects.join('\n')}\n`)];
  for (const [i, body] of streams.entries()) {
    parts.push(strToU8(`${10 + i} 0 obj << /Type /ObjStm /Filter /FlateDecode /Length ${body.length} >>\nstream\n`), body, strToU8('\nendstream\nendobj\n'));
  }
  parts.push(strToU8('trailer << /Root 1 0 R >>\n%%EOF\n'));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('upload content scan', () => {
  it('passes the sample planner PDF, a plain DOCX and text', async () => {
    expect(scanUpload(new Uint8Array(await buildSamplePlannerPdf()), 'pdf')).toBeNull();
    expect(scanUpload(briefDocx(), 'docx')).toBeNull();
    expect(scanUpload(strToU8('Monday Map: $12, six pages.'), 'text')).toBeNull();
  });

  it('finds JavaScript behind #xx name escapes and inside a compressed object stream', () => {
    const escaped = pdfWith(['1 0 obj << /Type /Catalog /OpenAction 3 0 R >> endobj', '3 0 obj << /S /Java#53cript /J#53 (x) >> endobj']);
    expect(scanUpload(escaped, 'pdf')).toMatchObject({ reason: 'active_content' });
    const hidden = pdfWith(['1 0 obj << /Type /Catalog >> endobj'], [deflateSync(strToU8('3 0 obj << /S /Launch /F (calc.exe) >> endobj'))]);
    expect(scanUpload(hidden, 'pdf')).toMatchObject({ reason: 'active_content', what: expect.stringMatching(/launch/) });
    expect(() => assertUploadAllowed(hidden, 'planner.pdf', RULE)).toThrow(/refused/);
  });

  it('refuses a DOCX with a macro project', () => {
    const files = unzipSync(briefDocx());
    const macro = zipSync({ ...files, 'word/vbaProject.bin': strToU8('macro') });
    expect(() => assertUploadAllowed(macro, 'brief.docx', RULE)).toThrow(/macros/);
  });
});
