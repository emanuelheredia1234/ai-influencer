/**
 * The private sample as a printable PDF (REQUIREMENTS N3): one worksheet with labeled blank
 * quantities, the instructions and one worked example whose arithmetic was checked by code.
 * Deterministic: the same content gives the same bytes (fixed document dates).
 */
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { fontsDir } from '@/server/media';
import type { SampleContent } from './types';

const INK = '#1B1740';
const VIOLET = '#4F3DB8';
const SLATE = '#4B5565';
const LINE = '#CDD1DC';
const WASH = '#EFEDFB';
const FIXED_DATE = new Date('2026-12-01T12:00:00.000Z');

const LEFT = 54;
const WIDTH = 504;

/** Characters the bundled fonts may lack are replaced with plain ones. */
function plain(text: string): string {
  return text
    .replace(/[×]/g, 'x')
    .replace(/[−–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x09\x0A\x0D\x20-\x7E -ÿ]/g, '');
}

export async function renderSamplePdf(content: SampleContent, opts: { productName: string; sellerName: string; sampleData: boolean }): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: 54, left: LEFT, right: LEFT, bottom: 40 },
    info: {
      Title: plain(content.title),
      Author: plain(opts.sellerName),
      Subject: plain(`Private sample: ${opts.productName}`),
      CreationDate: FIXED_DATE,
      ModDate: FIXED_DATE,
    },
  });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const fonts = fontsDir();
  doc.registerFont('display', path.join(fonts, 'SpaceGrotesk-Bold.ttf'));
  doc.registerFont('regular', path.join(fonts, 'DMSans-Regular.ttf'));
  doc.registerFont('medium', path.join(fonts, 'DMSans-Medium.ttf'));
  doc.registerFont('mono', path.join(fonts, 'DMMono-Regular.ttf'));

  // Header
  doc.font('mono').fontSize(8).fillColor(VIOLET).text(plain(`PRIVATE SAMPLE${opts.sampleData ? ' · SAMPLE DATA' : ''} · ${opts.productName}`.toUpperCase()), LEFT, 40, { width: WIDTH });
  doc.font('display').fontSize(22).fillColor(INK).text(plain(content.title), LEFT, 58, { width: WIDTH });
  if (content.intro) doc.moveDown(0.3).font('regular').fontSize(11).fillColor(SLATE).text(plain(content.intro), { width: WIDTH });
  doc.moveDown(0.8);

  // Instructions
  doc.font('medium').fontSize(12).fillColor(INK).text('How to use it', { width: WIDTH });
  doc.moveDown(0.2);
  content.instructions.forEach((line, i) => {
    doc.font('regular').fontSize(10.5).fillColor(INK).text(plain(`${i + 1}. ${line}`), { width: WIDTH });
  });
  doc.moveDown(0.8);

  // Blank worksheet: one row per labeled quantity.
  doc.font('medium').fontSize(12).fillColor(INK).text('Your numbers', { width: WIDTH });
  doc.moveDown(0.3);
  const rowH = 24;
  for (const field of content.fields) {
    if (doc.y + rowH > 740) doc.addPage();
    const y = doc.y;
    doc.rect(LEFT, y, WIDTH, rowH).lineWidth(0.6).strokeColor(LINE).stroke();
    doc.font('regular').fontSize(10).fillColor(INK).text(plain(field.label), LEFT + 8, y + 7, { width: 260, lineBreak: false });
    doc.font('mono').fontSize(9).fillColor(SLATE).text(plain(field.unit), LEFT + WIDTH - 60, y + 8, { width: 52, align: 'right', lineBreak: false });
    doc.y = y + rowH;
    doc.x = LEFT;
  }
  doc.moveDown(1);

  // Worked example
  if (doc.y > 560) doc.addPage();
  const boxTop = doc.y;
  doc.font('medium').fontSize(12).fillColor(INK).text('Worked example (arithmetic checked)', LEFT, boxTop, { width: WIDTH });
  doc.font('regular').fontSize(10).fillColor(SLATE).text(plain(content.example.description), { width: WIDTH });
  doc.moveDown(0.3);
  for (const step of content.example.steps) {
    if (doc.y > 730) doc.addPage();
    const y = doc.y;
    doc.rect(LEFT, y, WIDTH, 20).fill(WASH);
    doc.font('regular').fontSize(9.5).fillColor(INK).text(plain(step.label), LEFT + 8, y + 5, { width: 200, lineBreak: false });
    doc.font('mono').fontSize(9).fillColor(SLATE).text(plain(step.expression), LEFT + 212, y + 5, { width: 190, lineBreak: false });
    doc.font('mono').fontSize(9.5).fillColor(INK).text(plain(`= ${step.result} ${step.unit}`), LEFT + 404, y + 5, { width: 92, align: 'right', lineBreak: false });
    doc.y = y + 22;
    doc.x = LEFT;
  }

  doc.moveDown(1.2);
  doc
    .font('regular')
    .fontSize(8)
    .fillColor(SLATE)
    .text(plain(`A private sample from ${opts.sellerName}. Please do not share it publicly. It is a test of an idea, not a finished product.`), LEFT, doc.y, { width: WIDTH });
  doc.end();
  return finished;
}
