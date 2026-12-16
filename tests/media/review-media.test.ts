/**
 * Review checks for the media library. Each test fails on a defect found in review and passes
 * once that defect is fixed.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  detectFfmpeg,
  pdfSegments,
  renderStill,
  renderVideo,
  validateUrl,
  zipEntryNames,
  type PdfExtraction,
  type VideoSpec,
} from '@/server/media';
import { childFfmpegPids } from './helpers';

const ffmpeg = await detectFfmpeg();
const workDir = mkdtempSync(path.join(os.tmpdir(), 'media-review-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function specWithLabel(label: string): VideoSpec {
  return {
    disclosure: { label },
    crossfadeMs: 0,
    scenes: [{ id: 's1', durationMs: 1000, background: 'wash', headline: 'Monday Map' }],
  };
}

describe('review: disclosure label', () => {
  it('a label the video fonts cannot draw is refused, not rendered as an empty pill', async () => {
    // "Advertisement" in Chinese. Every character is outside the bundled fonts.
    const first: Buffer | Error = await renderStill(specWithLabel('广告'), 0).catch((error: Error) => error);
    if (first instanceof Error) {
      expect(first.message).toMatch(/disclosure|label/i);
      return;
    }
    // A different label in the same script gives the very same frame: no label text is on it.
    const second = await renderStill(specWithLabel('告广'), 0);
    expect(first.equals(second), 'the disclosure pill is drawn without any text').toBe(false);
  }, 30_000);

  it('a label within the 80-character limit is drawn in full, not cut off with an ellipsis', async () => {
    const base = 'Paid ad for Monday Map, a weekly planner • The presenter is an AI-generated ';
    const a = `${base}host`;
    const b = `${base}hose`;
    expect(a.length).toBeLessThanOrEqual(80);
    const first: Buffer | Error = await renderStill(specWithLabel(a), 0).catch((error: Error) => error);
    if (first instanceof Error) {
      // Refusing a label that does not fit is also acceptable.
      expect(first.message).toMatch(/disclosure|label/i);
      return;
    }
    const second = await renderStill(specWithLabel(b), 0);
    // If the end of the label were drawn, the two frames would differ.
    expect(first.equals(second), 'the end of the disclosure label ("AI-generated host") is not on the frame').toBe(false);
  }, 30_000);
});

describe('review: render queue', () => {
  it.skipIf(!ffmpeg.ok)(
    'a render waiting behind another one rejects as soon as it is cancelled',
    async () => {
      const long: VideoSpec = {
        disclosure: { label: 'Ad • AI presenter' },
        crossfadeMs: 0,
        scenes: Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, durationMs: 5000, headline: `Scene ${i}`, motion: 'zoom-in' as const })),
      };
      const first = new AbortController();
      const running = renderVideo(long, { workDir, signal: first.signal });
      const runningSettled = running.then(
        () => 'resolved',
        () => 'rejected',
      );

      const second = new AbortController();
      const queued = renderVideo(long, { workDir, signal: second.signal });
      const queuedSettled = queued.then(
        () => 'resolved' as const,
        (error: unknown) => error,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const cancelledAt = performance.now();
      second.abort();

      const outcome = await Promise.race([queuedSettled, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 2000))]);
      const waitedMs = performance.now() - cancelledAt;

      // Clean up: stop the first render and wait for both.
      first.abort();
      await runningSettled;
      await queuedSettled;
      expect(readdirSync(workDir)).toEqual([]);
      const leftovers = childFfmpegPids();
      if (leftovers !== null) expect(leftovers).toEqual([]);

      expect(outcome, `the cancelled render was still pending ${Math.round(waitedMs)} ms after abort()`).toMatchObject({ code: 'aborted' });
    },
    90_000,
  );
});

describe('review: safeFetch address rules', () => {
  it('refuses IPv4-compatible IPv6 literals that embed a loopback or private address', () => {
    // ::127.0.0.1 and ::10.0.0.1 (deprecated ::/96) embed an IPv4 address like NAT64 and 6to4 do.
    for (const url of ['http://[::127.0.0.1]/', 'http://[::7f00:1]/', 'http://[::a00:1]/', 'http://[::a9fe:a9fe]/']) {
      expect(() => validateUrl(url), url).toThrow(expect.objectContaining({ code: 'blocked_address' }));
    }
  });
});

describe('review: locators', () => {
  it('pdfSegments leaves out pages flagged looksScanned, as its documentation says', () => {
    const doc: PdfExtraction = {
      pageCount: 2,
      looksScanned: false,
      warnings: [],
      meta: { encrypted: false },
      pages: [
        {
          pageNo: 1,
          text: 'Monday Map weekly planner overview',
          lines: [{ text: 'Monday Map weekly planner overview', rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.02 }, spans: [] }],
          charCount: 30,
          looksScanned: false,
          widthPt: 612,
          heightPt: 792,
        },
        {
          pageNo: 2,
          text: 'Scan 0003',
          lines: [{ text: 'Scan 0003', rect: { x: 0.1, y: 0.95, w: 0.1, h: 0.02 }, spans: [] }],
          charCount: 8,
          looksScanned: true,
          widthPt: 612,
          heightPt: 792,
        },
      ],
    } as PdfExtraction;
    const segments = pdfSegments(doc);
    expect(segments.map((s) => s.locator.page)).toEqual([1]);
  });
});

describe('review: zip entry names', () => {
  it('never gives a file the same path as a folder used by another entry', () => {
    const names = zipEntryNames([{ name: 'notes' }, { name: 'notes/today.txt' }]);
    const folders = new Set(names.flatMap((name) => name.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/').toLowerCase())));
    for (const name of names) expect(folders.has(name.toLowerCase()), `"${name}" is both a file and a folder`).toBe(false);
  });
});
