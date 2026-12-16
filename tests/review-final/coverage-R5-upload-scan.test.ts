/**
 * Review (requirements coverage, R5): "Validate file type and size, **scan uploads**, isolate
 * parsers ..." (OWASP file upload, policy reference [12]). Type, size and parser isolation are
 * implemented; there is no content scan. `assertUploadAllowed` (src/server/media/sniff.ts) checks
 * only emptiness, size, magic bytes and extension, so the standard EICAR anti-virus test file
 * and a PDF that runs JavaScript on open (/OpenAction → /JavaScript) are both accepted for the
 * product-source upload (`importFileSource` uses this rule), and the PDF is stored as the
 * product file that buyers later download.
 *
 * Expected: uploads are scanned; known-malicious content and active PDF content are refused
 * (or quarantined for manual review) before they are stored.
 */
import { describe, expect, it } from 'vitest';
import { assertUploadAllowed } from '@/server/media';

const enc = new TextEncoder();
const RULE = { allow: ['pdf', 'docx', 'text'] as const, maxBytes: 25 * 1024 * 1024 };

// The EICAR test string is harmless by design; every anti-virus engine reports it.
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const ACTIVE_PDF = [
  '%PDF-1.4',
  '1 0 obj << /Type /Catalog /Pages 2 0 R /OpenAction 3 0 R >> endobj',
  '2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj',
  "3 0 obj << /S /JavaScript /JS (app.launchURL('https://example.invalid/x')) >> endobj",
  'trailer << /Root 1 0 R >>',
  '%%EOF',
].join('\n');

describe('R5: uploads are scanned, not only typed', () => {
  it('refuses the EICAR anti-virus test file', () => {
    expect(() => assertUploadAllowed(enc.encode(EICAR), 'notes.txt', { ...RULE, allow: [...RULE.allow] })).toThrow();
  });

  it('refuses a PDF that runs JavaScript when opened', () => {
    expect(() => assertUploadAllowed(enc.encode(ACTIVE_PDF), 'planner.pdf', { ...RULE, allow: [...RULE.allow] })).toThrow();
  });
});
