import PDFDocument from 'pdfkit';
import { createCanvas } from '@napi-rs/canvas';
import { runPendingJobs } from '@/server/core';
import { registerEvidenceJobs } from '@/server/evidence/jobs';
import { registerEvidenceSimulators } from '@/server/evidence/simulators';
import { setPageFetcherForTests, type PageFetcher } from '@/server/evidence/fetcher';
import { createProduct, importFileSource } from '@/server/evidence';
import { buildSamplePlannerPdf, FetchBlockedError, type SamplePlannerOptions } from '@/server/media';
import type { Ctx } from '@/server/core';
import type { WorkspaceSettings } from '@/db/types';
import { createTestWorkspace, fixedClock } from '../helpers/factories';

export async function setupEvidence(opts: { isDemo?: boolean; name?: string; settings?: Partial<WorkspaceSettings> } = {}) {
  registerEvidenceJobs();
  registerEvidenceSimulators();
  const clock = fixedClock('2026-12-10T17:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now, isDemo: opts.isDemo, name: opts.name, settings: opts.settings });
  const drain = () => runPendingJobs({ now: clock.now, workspaceId: ws.ctx.workspaceId });
  return { ...ws, clock, drain };
}

/** Create Monday Map, upload the sample planner and run the import + extraction jobs. */
export async function importPlanner(ctx: Ctx, drain: () => Promise<number>, pdf?: SamplePlannerOptions) {
  const product = await createProduct(ctx, { name: 'Monday Map', mode: 'promotion', kind: 'document' });
  const bytes = await buildSamplePlannerPdf(pdf);
  const imported = await importFileSource(ctx, product.id, { filename: 'Monday Map.pdf', bytes });
  await drain();
  return { product, imported, bytes };
}

export function checkoutHtml(price: string): string {
  return `<!doctype html><html><head><title>Monday Map checkout</title></head><body><main><h1>Monday Map</h1><p>Printable weekly planner, edition 2.</p><p class="price">Price: ${price}</p><p>Instant PDF download.</p></main></body></html>`;
}

/** Serve fixed pages by URL; a URL mapped to an Error fails like an unreachable page. */
export function servePages(pages: Record<string, string | Error>): void {
  const fetcher: PageFetcher = async (url) => {
    const page = pages[url];
    if (page === undefined) throw new FetchBlockedError('http_error', 'The page answered with HTTP status 404.', { status: 404 });
    if (page instanceof Error) throw page;
    const body = Buffer.from(page, 'utf8');
    return { finalUrl: url, status: 200, contentType: 'text/html', charset: 'utf-8', bytes: body.length, body, text: page, redirects: [], remoteAddress: '203.0.113.10' };
  };
  setPageFetcherForTests(fetcher);
}

export function resetPages(): void {
  setPageFetcherForTests(null);
}

/** A two-page PDF: page 1 has text, page 2 is only an image (a scan). */
export async function scannedPdf(): Promise<Buffer> {
  const canvas = createCanvas(600, 800);
  const g = canvas.getContext('2d');
  g.fillStyle = '#f4f1ea';
  g.fillRect(0, 0, 600, 800);
  g.fillStyle = '#333';
  for (let i = 0; i < 30; i++) g.fillRect(60, 60 + i * 22, 300 + ((i * 37) % 180), 8);
  const png = await canvas.encode('png');
  const doc = new PDFDocument({ size: 'LETTER', autoFirstPage: false, info: { CreationDate: new Date('2026-11-02T12:00:00Z') } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  doc.on('data', (c: Buffer) => chunks.push(c));
  doc.addPage();
  doc.font('Helvetica').fontSize(18).text('Garden Journal', 72, 72);
  doc.fontSize(12).text('A printable garden journal. What is included: 1 cover, 1 seed log, 1 harvest log.', 72, 110, { width: 460 });
  doc.text('Price: $9', 72, 160);
  doc.addPage();
  doc.image(png, 0, 0, { width: 612, height: 792 });
  doc.end();
  return done;
}
