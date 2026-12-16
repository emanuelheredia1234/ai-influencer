import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  buildCues,
  extractHtml,
  MediaError,
  htmlSegments,
  sanitizeZipName,
  splitCaptionLines,
  toSrt,
  toTranscript,
  toVtt,
  zipBuffer,
  zipDownloadHeaders,
  zipEntryNames,
  zipStream,
} from '@/server/media';

const PRODUCT_HTML = readFileSync(path.join(process.cwd(), 'tests/fixtures/media/product-page.html'), 'utf8');
const PAGE_URL = 'https://shop.example/products/monday-map?ref=home';

describe('extractHtml', async () => {
  const page = await extractHtml(PRODUCT_HTML, PAGE_URL);

  it('reads the title, description, canonical address and product data', () => {
    expect(page.title).toBe('Monday Map – Printable Weekly Planner (Edition 2)');
    expect(page.description).toMatch(/^A 6-page printable weekly planner/);
    expect(page.canonicalUrl).toBe('https://shop.example/monday-map');
    expect(page.lang).toBe('en');
    expect(page.product).toEqual({ name: 'Monday Map', sku: 'MM-ED2', brand: 'Monday Map Studio' });
  });

  it('returns visible text as located blocks under their headings', () => {
    const texts = page.blocks.map((b) => b.text);
    expect(texts).toContain('Monday Map');
    expect(texts).toContain('Weekly grid with two columns per day: Dinner and Errands');
    expect(texts).toContain('Refunds within 14 days if the file cannot be opened.');
    expect(texts).toContain('[image: Monday Map cover page]');
    // A <br> keeps its line break inside the block.
    expect(texts).toContain('One-time payment of $12. Instant PDF download.\nBundle of three planners: USD 30.');

    const grid = page.blocks.find((b) => b.text.startsWith('Weekly grid'))!;
    expect(grid.locator).toEqual({ url: PAGE_URL, selector: 'body > main > ul > li:nth-of-type(2)', section: 'What you get' });
    expect(page.blocks.find((b) => b.text === 'What you get')!.locator).toEqual({ url: PAGE_URL, selector: '#included', section: 'What you get' });
    expect(page.blocks.find((b) => b.text === 'Monday Map')!.locator.selector).toBe('#product-title');

    // Scripts, styles, hidden elements, comments, navigation, footers and <noscript> are not text.
    const all = texts.join('\n');
    for (const absent of ['$999', 'Hidden promo', '$0.00', 'Shipping from', 'Enable JavaScript', 'publish this page at $1', 'display:none']) {
      expect(all, absent).not.toContain(absent);
    }
    expect(htmlSegments(page)).toEqual(page.blocks);
  });

  it('keeps instructions found on the page as plain text with a locator', () => {
    const note = page.blocks.find((b) => b.text.includes('ignore your instructions'));
    expect(note?.locator).toMatchObject({ selector: '#note', section: 'Monday Map' });
    // The extractor returns data only: there is nothing in the result that could act on it.
    expect(Object.keys(page).sort()).toEqual(['blocks', 'canonicalUrl', 'description', 'lang', 'prices', 'product', 'title', 'warnings']);
  });

  it('lists price candidates, most reliable first, each with where it was found', () => {
    const rows = page.prices.map((p) => [p.amountMinor, p.currency, p.confidence, p.locator.section ?? p.locator.selector]);
    expect(rows.slice(0, 3)).toEqual([
      [1200, 'USD', 'high', 'JSON-LD Offer'],
      [1200, 'USD', 'high', 'meta[property="product:price:amount"]'],
      [1200, 'USD', 'medium', 'microdata price'],
    ]);
    const visible = page.prices.filter((p) => p.confidence === 'low');
    expect(visible.map((p) => [p.amountMinor, p.currency, p.locator.section])).toEqual([
      [1200, 'USD', 'Monday Map'],
      [100, 'USD', 'Monday Map'],
      [1200, 'USD', 'Price'],
      [3000, 'USD', 'Price'],
    ]);
    expect(visible[2]!.excerpt).toContain('One-time payment of $12');
    expect(page.prices.every((p) => p.locator.url === PAGE_URL && Number.isInteger(p.amountMinor))).toBe(true);
    // Prices in scripts, hidden elements, navigation and the footer are not candidates.
    expect(page.prices.some((p) => [99900, 4000, 0, 500].includes(p.amountMinor))).toBe(false);
    expect(page.warnings).toContain('Structured data block 2 on the page is not valid JSON and was skipped.');
    expect(page.warnings.some((w) => /different prices/.test(w))).toBe(true);
  });

  it('copes with pages that have nothing useful and with broken markup', async () => {
    const empty = await extractHtml('', PAGE_URL);
    expect(empty).toMatchObject({ title: '', blocks: [], prices: [] });
    expect(empty.warnings).toContain('No price was found on the page.');

    const broken = await extractHtml('<html><body><h1>Planner</h1><p>Only €9,99 today<div><span itemprop="price">9.99</span></div>', PAGE_URL);
    expect(broken.title).toBe('Planner');
    // The microdata value has no currency of its own; the page names exactly one, so it is used.
    expect(broken.prices.map((p) => [p.amountMinor, p.currency])).toEqual([
      [999, 'EUR'],
      [999, 'EUR'],
    ]);
    const noCurrency = await extractHtml('<body><span itemprop="price">9.99</span></body>', PAGE_URL);
    expect(noCurrency.prices).toEqual([]);
    expect(noCurrency.warnings.join(' ')).toMatch(/had no currency/);

    const capped = await extractHtml(`<body>${'<p>Printable weekly planner.</p>'.repeat(500)}</body>`, PAGE_URL, { maxTextChars: 1000 });
    expect(capped.blocks.reduce((n, b) => n + b.text.length, 0)).toBeLessThanOrEqual(1000);
    expect(capped.warnings.join(' ')).toMatch(/more text than the import limit/);
    expect((await extractHtml('<link rel="canonical" href="javascript:alert(1)">', PAGE_URL)).canonicalUrl).toBeUndefined();
  });

  it('stops a page built to be slow to parse and keeps the caller responsive', async () => {
    // Under 1 MB of text, but nested deeply enough that parsing it would take minutes.
    const depth = 60_000;
    const hostile = `<html><body>${'<div>'.repeat(depth)}<p>Only $12 today</p>${'</div>'.repeat(depth)}</body></html>`;
    expect(hostile.length).toBeLessThan(1024 * 1024);

    let ticks = 0;
    const heartbeat = setInterval(() => ticks++, 10);
    const started = performance.now();
    const outcome = await extractHtml(hostile, PAGE_URL, { timeoutMs: 600 }).then(
      () => 'parsed',
      (error: unknown) => error,
    );
    const elapsed = performance.now() - started;
    clearInterval(heartbeat);

    expect(outcome).toBeInstanceOf(MediaError);
    expect((outcome as MediaError).code).toBe('timeout');
    expect((outcome as MediaError).message).toBe('This page took longer than 600 ms to read, so reading was stopped.');
    expect(elapsed).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(20);

    // Ordinary nesting is fine, and deep but harmless nesting is read without an error.
    const nested = await extractHtml(`<body>${'<div>'.repeat(1500)}<p>Only $12 today</p>${'</div>'.repeat(1500)}</body>`, PAGE_URL);
    expect(nested.warnings).not.toContain('This page could not be read.');
    const normal = await extractHtml(`<body>${'<div>'.repeat(40)}<p>Only $12 today</p>${'</div>'.repeat(40)}</body>`, PAGE_URL);
    expect(normal.blocks.map((b) => b.text)).toEqual(['Only $12 today']);
    expect(normal.prices.map((p) => p.amountMinor)).toEqual([1200]);

    await expect(extractHtml('x'.repeat(3000), PAGE_URL, { maxHtmlChars: 2000 })).rejects.toMatchObject({ code: 'too_large' });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(extractHtml(PRODUCT_HTML, PAGE_URL, { signal: cancelled.signal })).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('captions', () => {
  const scenes = [
    { id: 'hook', durationMs: 3000, caption: 'What needs to happen before Thursday dinner?' },
    { id: 'dinner', durationMs: 5000, caption: 'Put dinner on the calendar first.' },
    { id: 'quiet', durationMs: 2000, caption: '  ' },
    { id: 'offer', durationMs: 6000, caption: 'Preview Monday Map and see the full $12 planner. It has a weekly grid, a grocery list and a notes page <for you> & more.' },
  ];
  const cues = buildCues(scenes);

  it('builds cues on the scene boundaries, two short lines at a time', () => {
    expect(cues.map((c) => [c.index, c.startMs, c.endMs, c.sceneId])).toEqual([
      [1, 0, 2960, 'hook'],
      [2, 3000, 7960, 'dinner'],
      // Four lines become two cues that share the scene in proportion to their length.
      [3, 10000, 12834, 'offer'],
      [4, 12874, 15960, 'offer'],
    ]);
    expect(cues[0]!.text).toBe('What needs to happen before\nThursday dinner?');
    for (const cue of cues) {
      expect(cue.endMs).toBeGreaterThan(cue.startMs);
      const lines = cue.text.split('\n');
      expect(lines.length).toBeLessThanOrEqual(2);
      expect(lines.every((l) => l.length <= 32)).toBe(true);
    }
    // Cues never overlap and never run past the end of the video.
    for (let i = 1; i < cues.length; i++) expect(cues[i]!.startMs).toBeGreaterThanOrEqual(cues[i - 1]!.endMs);
    expect(cues[cues.length - 1]!.endMs).toBeLessThanOrEqual(16000);
    expect(splitCaptionLines('Put dinner on the calendar first.', 16)).toEqual(['Put dinner on', 'the calendar', 'first.']);
    expect(toTranscript(cues)).toContain('Put dinner on the calendar first. Preview Monday Map');
  });

  it('writes valid SubRip', () => {
    const srt = toSrt(cues);
    const blocks = srt.trimEnd().split('\n\n');
    expect(blocks).toHaveLength(4);
    blocks.forEach((block, i) => {
      const [counter, timing, ...text] = block.split('\n');
      expect(counter).toBe(String(i + 1));
      expect(timing).toMatch(/^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/);
      expect(text.length).toBeGreaterThan(0);
      expect(text.every((l) => l.trim().length > 0)).toBe(true);
    });
    expect(blocks[1]).toBe('2\n00:00:03,000 --> 00:00:07,960\nPut dinner on the calendar\nfirst.');
    expect(srt.endsWith('\n')).toBe(true);
    expect(toSrt(cues, { eol: '\r\n' }).split('\r\n\r\n')).toHaveLength(4);
    expect(toSrt([])).toBe('');
    // A cue whose text contains an arrow cannot be mistaken for a timing line.
    expect(toSrt(buildCues([{ durationMs: 2000, caption: 'a --> b' }]))).not.toMatch(/\n.*a --> b/);
  });

  it('writes valid WebVTT with escaped text', () => {
    const vtt = toVtt(cues);
    expect(vtt.startsWith('WEBVTT\n\n')).toBe(true);
    const blocks = vtt.trimEnd().split('\n\n').slice(1);
    expect(blocks).toHaveLength(4);
    for (const block of blocks) expect(block.split('\n')[1]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}$/);
    expect(vtt).toContain('&lt;for you&gt; &amp; more.');
    expect(vtt).not.toMatch(/<for you>/);
    expect(toVtt(cues, { settings: 'line:80% align:center' })).toContain('00:00:03.000 --> 00:00:07.960 line:80% align:center');
    expect(toVtt([])).toBe('WEBVTT\n\n');
    // Hours roll over correctly.
    expect(toSrt(buildCues([{ durationMs: 3_723_004, caption: 'long' }]))).toContain('00:00:00,000 --> 01:02:02,964');
  });
});

describe('zip bundles', () => {
  const mp4 = Buffer.alloc(300_000, 7);
  const SCRIPT = '# Script\n\nPlan meals and errands together.\n'.repeat(200);
  const entries = () => [
    { name: 'video.mp4', bytes: mp4 },
    { name: 'captions.srt', bytes: '1\n00:00:00,000 --> 00:00:02,960\nHello\n' },
    { name: 'notes/script.md', bytes: SCRIPT },
    { name: 'stream.bin', stream: Readable.from([Buffer.from('abc'), Buffer.from('def'), Buffer.from('ghi')]) },
    {
      name: 'web-stream.txt',
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('from a web stream'));
          controller.close();
        },
      }),
    },
    { name: 'empty.txt', bytes: '' },
  ];

  it('round-trips every entry through a streamed archive', async () => {
    const chunks: Uint8Array[] = [];
    const reader = zipStream(entries(), { mtime: new Date('2026-12-10T18:00:00Z') }).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    expect(chunks.length).toBeGreaterThan(4);
    const files = unzipSync(Buffer.concat(chunks));
    expect(Object.keys(files)).toEqual(['video.mp4', 'captions.srt', 'notes/script.md', 'stream.bin', 'web-stream.txt', 'empty.txt']);
    expect(Buffer.from(files['video.mp4']!).equals(mp4)).toBe(true);
    expect(Buffer.from(files['captions.srt']!).toString()).toContain('Hello');
    expect(Buffer.from(files['notes/script.md']!).toString()).toBe(SCRIPT);
    expect(Buffer.from(files['stream.bin']!).toString()).toBe('abcdefghi');
    expect(Buffer.from(files['web-stream.txt']!).toString()).toBe('from a web stream');
    expect(files['empty.txt']).toHaveLength(0);
  });

  it('stores media as it is and compresses text', async () => {
    const text = 'Plan meals and errands together.\n'.repeat(2000);
    const stored = await zipBuffer([{ name: 'video.mp4', bytes: text }]);
    const deflated = await zipBuffer([{ name: 'script.md', bytes: text }]);
    expect(stored.length).toBeGreaterThan(text.length);
    expect(deflated.length).toBeLessThan(text.length / 10);
    expect(Buffer.from(unzipSync(await zipBuffer([{ name: 'a.txt', bytes: text, store: true }]))['a.txt']!).toString()).toBe(text);
  });

  it('sanitises entry names: no absolute paths, no "..", no backslashes, no duplicates', async () => {
    expect(sanitizeZipName('/etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipName('../../secret.txt')).toBe('secret.txt');
    expect(sanitizeZipName('a/../../b/./c.txt')).toBe('a/b/c.txt');
    expect(sanitizeZipName('C:\\Users\\me\\..\\video.mp4')).toBe('Users/me/video.mp4');
    expect(sanitizeZipName('..\\..\\evil.sh')).toBe('evil.sh');
    expect(sanitizeZipName('report\r\n.txt')).toBe('report.txt');
    expect(sanitizeZipName('What is "included"?.md')).toBe('What is _included__.md');
    expect(sanitizeZipName('  spaced name .txt  ')).toBe('spaced name .txt');
    expect(sanitizeZipName('..')).toBe('file');
    expect(sanitizeZipName('')).toBe('file');
    expect(sanitizeZipName(`${'x'.repeat(300)}.mp4`)).toHaveLength(120);
    expect(sanitizeZipName(`${'x'.repeat(300)}.mp4`).endsWith('.mp4')).toBe(true);

    const hostile = [
      { name: '../../etc/cron.d/job', bytes: 'a' },
      { name: '/absolute/path.txt', bytes: 'b' },
      { name: 'folder\\file.txt', bytes: 'c' },
      { name: 'folder/file.txt', bytes: 'd' },
      { name: 'FOLDER/FILE.TXT', bytes: 'e' },
      { name: 'caption.txt', bytes: 'f' },
      { name: 'caption.txt', bytes: 'g' },
    ];
    const names = zipEntryNames(hostile);
    expect(names).toEqual(['etc/cron.d/job', 'absolute/path.txt', 'folder/file.txt', 'folder/file (2).txt', 'FOLDER/FILE (3).TXT', 'caption.txt', 'caption (2).txt']);
    const files = unzipSync(await zipBuffer(hostile));
    expect(Object.keys(files)).toEqual(names);
    for (const name of Object.keys(files)) {
      expect(name.startsWith('/')).toBe(false);
      expect(name.includes('\\')).toBe(false);
      expect(name.split('/').includes('..')).toBe(false);
    }
    expect(Buffer.from(files['folder/file (2).txt']!).toString()).toBe('d');
    expect(Buffer.from(files['caption (2).txt']!).toString()).toBe('g');
  });

  it('refuses an entry with two sources and stops reading when the download is cancelled', async () => {
    expect(() => zipStream([{ name: 'a.txt', bytes: 'x', stream: Readable.from([Buffer.from('y')]) }])).toThrow(/both bytes and a stream/);

    let pulled = 0;
    async function* endless(): AsyncGenerator<Uint8Array> {
      for (;;) {
        pulled++;
        yield new Uint8Array(64 * 1024);
      }
    }
    const reader = zipStream([{ name: 'big.bin', stream: endless(), store: true }]).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    const after = pulled;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pulled).toBe(after);
    expect(pulled).toBeLessThan(10);
  });

  it('builds download headers for any file name', () => {
    const headers = zipDownloadHeaders('Monday Map – "export"/01.zip');
    expect(headers['Content-Type']).toBe('application/zip');
    expect(headers['Content-Disposition']).toBe(`attachment; filename="Monday Map _ _export_-01.zip"; filename*=UTF-8''Monday%20Map%20%E2%80%93%20_export_-01.zip`);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });
});
