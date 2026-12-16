/**
 * The demo product: "Monday Map", a six-page printable weekly planner, edition 2, sold for $12
 * (REQUIREMENTS §2, §4, I2). The demo seed and the tests use this file both as the uploaded
 * source and as the paid download.
 *
 * What the file states, so claims can be checked against it:
 * - page 1: the name, "Edition 2", the price "$12", six pages, US Letter;
 * - page 2: how to use it and what is included;
 * - page 4: the weekly grid with a Dinner column and an Errands column, Monday to Sunday.
 * It makes no outcome promises ("save five hours" is nowhere in it).
 *
 * The bytes are the same on every call with the same options: the dates are fixed and pdfkit
 * derives its document id from them.
 */
import PDFDocument from 'pdfkit';
import { assertFontsPresent, fontPath } from './fonts';

export const SAMPLE_PLANNER = {
  name: 'Monday Map',
  fileName: 'Monday Map.pdf',
  edition: 2,
  priceMinor: 1200,
  currency: 'USD',
  pageCount: 6,
  /** The page the owner permits as a public sample: the weekly grid with both columns. */
  samplePage: 4,
  dinnerColumn: 'Dinner',
  errandsColumn: 'Errands',
} as const;

export interface SamplePlannerOptions {
  /** Price printed on the cover. Default "$12". */
  priceLabel?: string;
  /** Edition number printed on the cover and in the footers. Default 2. */
  edition?: number;
  /**
   * Extra paragraph printed at the bottom of page 2. Tests use it to plant text that an
   * importer must treat as data (REQUIREMENTS F1).
   */
  note?: string;
}

const INK = '#1B1740';
const VIOLET = '#4F3DB8';
const LAVENDER = '#B8ACF6';
const WASH = '#EFEDFB';
const MIST = '#F4F5F8';
const SLATE = '#4B5565';
const LINE = '#CDD1DC';
const PAPER = '#FFFFFF';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const FIXED_DATE = new Date('2026-11-02T12:00:00.000Z');

const PAGE_W = 612;
const LEFT = 54;
const CONTENT_W = 504;

export async function buildSamplePlannerPdf(options: SamplePlannerOptions = {}): Promise<Buffer> {
  const priceLabel = options.priceLabel ?? '$12';
  const edition = options.edition ?? SAMPLE_PLANNER.edition;
  assertFontsPresent();

  const doc = new PDFDocument({
    size: 'LETTER',
    // pdfkit starts a new page for any text placed below (height - bottom margin). The footers
    // sit at y = 752, so the bottom margin has to stay smaller than 40 pt.
    margins: { top: 54, left: LEFT, right: LEFT, bottom: 24 },
    autoFirstPage: false,
    info: {
      Title: `Monday Map: printable weekly planner (edition ${edition})`,
      Author: 'Monday Map Studio',
      Subject: 'Printable weekly planner',
      Keywords: 'planner, weekly, printable, dinner, errands',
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

  doc.registerFont('display', fontPath('SpaceGrotesk-Bold.ttf'));
  doc.registerFont('regular', fontPath('DMSans-Regular.ttf'));
  doc.registerFont('medium', fontPath('DMSans-Medium.ttf'));
  doc.registerFont('bold', fontPath('DMSans-Bold.ttf'));

  const pageFrame = (title: string, pageNo: number) => {
    doc.addPage();
    doc.rect(0, 0, PAGE_W, 792).fill(PAPER);
    doc.fillColor(INK).font('display').fontSize(22).text(title, LEFT, 48, { lineBreak: false });
    doc.moveTo(LEFT, 82).lineTo(LEFT + CONTENT_W, 82).lineWidth(1.5).strokeColor(VIOLET).stroke();
    // A standard, non-embedded font on purpose: readers must cope with those too.
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor(SLATE)
      .text(`Monday Map · Edition ${edition} · Page ${pageNo} of 6`, LEFT, 752, { width: CONTENT_W, align: 'center', lineBreak: false });
    doc.fillColor(INK);
  };

  // Page 1: cover
  doc.addPage();
  doc.rect(0, 0, PAGE_W, 792).fill(INK);
  doc.roundedRect(LEFT, 120, CONTENT_W, 470, 18).fill(PAPER);
  doc.fillColor(VIOLET).font('display').fontSize(62).text('Monday Map', LEFT, 190, { width: CONTENT_W, align: 'center' });
  doc.fillColor(INK).font('medium').fontSize(22).text('Printable weekly planner', LEFT, 275, { width: CONTENT_W, align: 'center' });
  doc.fillColor(SLATE).font('regular').fontSize(14).text(`Edition ${edition}`, LEFT, 312, { width: CONTENT_W, align: 'center' });
  doc
    .fillColor(INK)
    .font('regular')
    .fontSize(13)
    .text('Plan dinners and errands for the whole week on one page.', 94, 370, { width: 424, align: 'center' });
  doc.font('bold').fontSize(30);
  const badgeW = Math.max(120, doc.widthOfString(priceLabel) + 56);
  doc.roundedRect((PAGE_W - badgeW) / 2, 430, badgeW, 56, 28).fill(VIOLET);
  doc.fillColor('#FFFFFF').text(priceLabel, (PAGE_W - badgeW) / 2, 440, { width: badgeW, align: 'center', lineBreak: false });
  doc
    .fillColor(SLATE)
    .font('regular')
    .fontSize(11)
    .text('Instant PDF download · 6 pages · US Letter (8.5 x 11 in)', LEFT, 520, { width: CONTENT_W, align: 'center' });
  doc
    .fillColor(LAVENDER)
    .font('regular')
    .fontSize(10)
    .text('© 2026 Monday Map Studio. For personal use only.', LEFT, 720, { width: CONTENT_W, align: 'center' });

  // Page 2: how to use
  pageFrame('How to use Monday Map', 2);
  const steps: [string, string][] = [
    ['1. Print the weekly grid', 'Print page 4 once per week. It fits US Letter and A4 (choose "Fit to page").'],
    ['2. Fill in the Dinner column', 'On Sunday evening, write one dinner idea next to each day, Monday through Sunday.'],
    ['3. Fill in the Errands column', 'Add the one or two errands that belong to each day, next to the dinner for that day.'],
    ['4. Build your grocery list', 'Copy the ingredients you are missing onto the grocery list on page 5.'],
    ['5. Review the month', 'Use the monthly overview on page 3 for birthdays, bills and appointments.'],
  ];
  let y = 110;
  for (const [heading, body] of steps) {
    doc.font('bold').fontSize(14).fillColor(INK).text(heading, LEFT, y);
    doc.font('regular').fontSize(11.5).fillColor(SLATE).text(body, LEFT, y + 20, { width: CONTENT_W });
    y += 72;
  }
  doc
    .font('regular')
    .fontSize(10)
    .fillColor(SLATE)
    .text(
      'What is included: 1 cover, 1 instructions page, 1 monthly overview, 1 weekly grid, 1 grocery list, 1 notes page. ' +
        'This is a digital download. No physical item is shipped.',
      LEFT,
      500,
      { width: CONTENT_W },
    );
  if (options.note) {
    doc.font('regular').fontSize(9).fillColor(SLATE).text(options.note.slice(0, 600), LEFT, 560, { width: CONTENT_W, height: 150, ellipsis: true });
  }

  // Page 3: monthly overview
  pageFrame('Monthly overview', 3);
  doc.font('regular').fontSize(11).fillColor(SLATE).text('Month: ______________________    Year: __________', LEFT, 96);
  const gridX = LEFT;
  const gridY = 130;
  const cellW = 72;
  const cellH = 96;
  DAYS.forEach((day, i) => {
    doc
      .font('bold')
      .fontSize(9)
      .fillColor(VIOLET)
      .text(day.slice(0, 3).toUpperCase(), gridX + i * cellW, gridY - 14, { width: cellW, align: 'center' });
  });
  doc.lineWidth(0.75).strokeColor(LINE);
  for (let r = 0; r <= 6; r++) doc.moveTo(gridX, gridY + r * cellH).lineTo(gridX + 7 * cellW, gridY + r * cellH).stroke();
  for (let c = 0; c <= 7; c++) doc.moveTo(gridX + c * cellW, gridY).lineTo(gridX + c * cellW, gridY + 6 * cellH).stroke();

  // Page 4: weekly grid, Day / Dinner / Errands, Monday to Sunday
  pageFrame('Weekly grid', 4);
  doc.font('regular').fontSize(11).fillColor(SLATE).text('Week of: ______________________', LEFT, 96);
  const tableX = LEFT;
  const tableY = 128;
  const dayW = 96;
  const colW = 204;
  const headH = 30;
  const rowH = 82;
  const tableW = dayW + 2 * colW;
  doc.rect(tableX, tableY, tableW, headH).fill(INK);
  doc.fillColor('#FFFFFF').font('bold').fontSize(13);
  doc.text('Day', tableX + 10, tableY + 8, { width: dayW - 20 });
  doc.text(SAMPLE_PLANNER.dinnerColumn, tableX + dayW + 10, tableY + 8, { width: colW - 20 });
  doc.text(SAMPLE_PLANNER.errandsColumn, tableX + dayW + colW + 10, tableY + 8, { width: colW - 20 });
  DAYS.forEach((day, i) => {
    const rowY = tableY + headH + i * rowH;
    if (i % 2 === 1) doc.rect(tableX, rowY, tableW, rowH).fill(MIST);
    doc.fillColor(INK).font('bold').fontSize(13).text(day, tableX + 10, rowY + 10, { width: dayW - 20 });
    doc.lineWidth(0.5).strokeColor(LINE);
    for (const colX of [tableX + dayW, tableX + dayW + colW]) {
      for (let k = 1; k <= 2; k++) {
        doc
          .moveTo(colX + 10, rowY + k * 28 + 8)
          .lineTo(colX + colW - 10, rowY + k * 28 + 8)
          .stroke();
      }
    }
  });
  doc.lineWidth(1).strokeColor('#9AA1B2');
  doc.rect(tableX, tableY, tableW, headH + 7 * rowH).stroke();
  for (let i = 1; i <= 7; i++) {
    const lineY = tableY + headH + (i - 1) * rowH;
    doc.moveTo(tableX, lineY).lineTo(tableX + tableW, lineY).stroke();
  }
  doc.moveTo(tableX + dayW, tableY).lineTo(tableX + dayW, tableY + headH + 7 * rowH).stroke();
  doc.moveTo(tableX + dayW + colW, tableY).lineTo(tableX + dayW + colW, tableY + headH + 7 * rowH).stroke();

  // Page 5: grocery list
  pageFrame('Grocery list', 5);
  const categories = ['Produce', 'Dairy and eggs', 'Pantry', 'Meat and fish', 'Frozen', 'Household'];
  categories.forEach((category, i) => {
    const colX = LEFT + (i % 2) * 262;
    const topY = 104 + Math.floor(i / 2) * 210;
    doc.font('bold').fontSize(13).fillColor(VIOLET).text(category, colX, topY);
    for (let k = 0; k < 7; k++) {
      const lineY = topY + 30 + k * 23;
      doc.lineWidth(0.75).strokeColor('#9AA1B2').rect(colX, lineY - 10, 10, 10).stroke();
      doc.lineWidth(0.5).strokeColor(LINE).moveTo(colX + 18, lineY).lineTo(colX + 236, lineY).stroke();
    }
  });

  // Page 6: notes
  pageFrame('Notes', 6);
  doc.rect(LEFT, 92, CONTENT_W, 26).fill(WASH);
  doc.font('regular').fontSize(11).fillColor(SLATE).text('Ideas, reminders and things to move to next week.', LEFT + 10, 99);
  doc.lineWidth(0.5).strokeColor(LINE);
  for (let lineY = 150; lineY <= 720; lineY += 29) doc.moveTo(LEFT, lineY).lineTo(LEFT + CONTENT_W, lineY).stroke();

  doc.end();
  return finished;
}
