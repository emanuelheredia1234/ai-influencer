/**
 * Builders for the media tests. Every fixture is made in memory: nothing is fetched and nothing
 * is written outside the system temp directory.
 */
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import PDFDocument from 'pdfkit';

type PdfOptions = ConstructorParameters<typeof PDFDocument>[0];

/** Run pdfkit and collect the bytes. */
export function makePdf(options: PdfOptions, draw: (doc: InstanceType<typeof PDFDocument>) => void): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', autoFirstPage: false, ...options });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    draw(doc);
    doc.end();
  });
}

/** Needs a password to open. */
export function encryptedPdf(): Promise<Buffer> {
  return makePdf({ userPassword: 'open-sesame', ownerPassword: 'owner-secret', pdfVersion: '1.7' }, (doc) => {
    doc.addPage();
    doc.fontSize(18).text('This PDF needs a password to open.', 54, 100);
  });
}

/** Opens without a password but carries the author's restrictions. */
export function ownerLockedPdf(): Promise<Buffer> {
  return makePdf({ ownerPassword: 'owner-secret', permissions: { printing: 'highResolution' }, pdfVersion: '1.7' }, (doc) => {
    doc.addPage();
    doc.fontSize(18).text('Owner-locked PDF: readable without a password.', 54, 100);
  });
}

/** A solid PNG of the given size with a few dark bars, standing in for a scanned sheet. */
export function pagePng(width = 850, height = 1100): Buffer {
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  g.fillStyle = '#f5f2ea';
  g.fillRect(0, 0, width, height);
  g.fillStyle = '#222222';
  for (let i = 0; i < 12; i++) g.fillRect(60, 120 + i * 60, width - 120 - (i % 3) * 90, 14);
  return canvas.toBuffer('image/png');
}

/** Pages that are pictures only: no text layer, like a scan. */
export function scannedPdf(pages = 2): Promise<Buffer> {
  const png = pagePng();
  return makePdf({}, (doc) => {
    for (let p = 0; p < pages; p++) {
      doc.addPage({ margin: 0 });
      doc.image(png, 0, 0, { width: 612, height: 792 });
    }
  });
}

export function manyPagesPdf(pages: number): Promise<Buffer> {
  return makePdf({}, (doc) => {
    for (let p = 1; p <= pages; p++) {
      doc.addPage();
      doc.fontSize(14).text(`Filler page ${p} of ${pages}`, 54, 100);
    }
  });
}

/**
 * A hostile one-page PDF: a few kilobytes on disk, but its content stream inflates to `ops`
 * text operators, which takes pdf.js seconds to walk through.
 */
export function slowPdf(ops: number): Buffer {
  const content = zlib.deflateSync(Buffer.from(`BT /F1 8 Tf 1 0 0 1 10 10 Tm ${'(planner) Tj 0 1 Td '.repeat(ops)}ET`));
  const objects: (string | null)[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n')];
  const offsets: number[] = [];
  let length = parts[0]!.length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk =
      body === null
        ? Buffer.concat([
            Buffer.from(`${i + 1} 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`),
            content,
            Buffer.from('\nendstream\nendobj\n'),
          ])
        : Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`);
    parts.push(chunk);
    length += chunk.length;
  });
  const table = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(
    Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`),
  );
  return Buffer.concat(parts);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const paragraph = (text: string, style?: string): string =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** A small product brief as a .docx: headings, paragraphs, a list and a table, zipped by hand. */
export function briefDocx(extraBody = ''): Uint8Array {
  const listItem = (text: string): string =>
    `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const body = [
    paragraph('Monday Map product brief', 'Heading1'),
    paragraph('Printable weekly planner, edition 2. Price: $12.'),
    paragraph('What is included', 'Heading2'),
    listItem('Six pages: cover, how to use, monthly overview, weekly grid, grocery list, notes.'),
    listItem('The weekly grid has two columns per day: Dinner and Errands.'),
    paragraph('Refund policy', 'Heading2'),
    paragraph('Refunds within 14 days if the file cannot be opened.'),
    `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Format</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>PDF, US Letter</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
    extraBody,
  ].join('');
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    'word/_rels/document.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>',
    ),
    'word/styles.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W}>` +
        '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>' +
        '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/></w:style></w:styles>',
    ),
    'word/numbering.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:numbering ${W}>` +
        '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>' +
        '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
    ),
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}</w:body></w:document>`),
  });
}

/** The pre-encoded MP4 that ships with the app (see src/server/providers/video). */
export function sampleMp4(): Buffer {
  return readFileSync(`${process.cwd()}/assets/media/simulated-clip.mp4`);
}

/** Temporary render directories currently on disk. */
export function renderTempDirs(parent = os.tmpdir()): string[] {
  return readdirSync(parent).filter((name) => name.startsWith('studio-render-'));
}

/**
 * FFmpeg processes started by this test process that still exist (running or not yet reaped).
 * Linux only; returns null where /proc is not available.
 */
export function childFfmpegPids(): number[] | null {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return null;
  }
  const mine: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      // "pid (comm) state ppid …": comm may contain spaces, so split after the last ")".
      const comm = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (comm.startsWith('ffmpeg') && ppid === process.pid) mine.push(Number(entry));
    } catch {
      // the process ended while we were looking
    }
  }
  return mine;
}
