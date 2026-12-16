/**
 * Review finding (UI, 360 px): a DataTable in `mobile="scroll"` mode is meant to scroll inside
 * its own box (ARCHITECTURE §13: "Every table must stay usable at 360 px (stack or horizontally
 * scroll inside its card)"). An EvidenceLabel in such a table carries a screen-reader-only text
 * (`sr-only` = `position: absolute`). The scroll box is not a containing block, so that span is
 * placed against the page and widens the whole document: /app/publish/[id] in the demo was
 * 589 px wide on a 360 px phone (the "Platform numbers" table), i.e. the page scrolls sideways.
 *
 * The check below renders the real component, compiles the real Tailwind/globals.css for the
 * classes it uses, lays it out in Chromium at 360 px and measures the document width.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { compile } from '@tailwindcss/node';
import { chromium } from 'playwright';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Card, DataTable, EvidenceLabel, type Column } from '@/ui';

type Row = { id: string; views: number; likes: number; comments: number; shares: number };

const columns: Column<Row>[] = [
  { key: 'at', header: 'Captured', primary: true, cell: () => 'Dec 14, 2026, 09:00' },
  { key: 'views', header: 'Views', numeric: true, cell: (r) => r.views.toLocaleString('en-US') },
  { key: 'likes', header: 'Likes', numeric: true, cell: (r) => r.likes.toLocaleString('en-US') },
  { key: 'comments', header: 'Comments', numeric: true, cell: (r) => r.comments.toLocaleString('en-US') },
  { key: 'shares', header: 'Shares', numeric: true, cell: (r) => r.shares.toLocaleString('en-US') },
  { key: 'label', header: 'Evidence', cell: () => <EvidenceLabel kind="self_reported" /> },
];

const rows: Row[] = [1, 2, 3].map((n) => ({ id: `m${n}`, views: 18_000 * n, likes: 420 * n, comments: 24 * n, shares: 12 * n }));

describe('flows/ui: a scrolling table keeps the page inside a 360 px phone', () => {
  it('does not widen the document (no sideways page scroll)', { timeout: 120_000 }, async () => {
    const body = renderToStaticMarkup(
      <main style={{ padding: 16 }}>
        <Card title="Platform numbers" eyebrow="Reported by the platform" padded={false}>
          <DataTable caption="Platform numbers" columns={columns} rows={rows} rowKey={(r) => r.id} mobile="scroll" />
        </Card>
      </main>,
    );
    const candidates = new Set<string>();
    for (const m of body.matchAll(/class="([^"]*)"/g)) for (const c of m[1]!.split(/\s+/)) if (c) candidates.add(c);
    const appDir = path.resolve(process.cwd(), 'src/app');
    const compiler = await compile(readFileSync(path.join(appDir, 'globals.css'), 'utf8'), { base: appDir, onDependency() {} });
    const css = compiler.build([...candidates]);

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
      await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body>${body}</body></html>`);
      const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }));
      // The table itself is wider than the phone; only its own box may scroll.
      expect(size.content, `document is ${size.content}px wide on a ${size.screen}px screen`).toBeLessThanOrEqual(size.screen);
    } finally {
      await browser.close();
    }
  });
});
