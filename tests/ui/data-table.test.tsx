import { describe, expect, it } from 'vitest';
import { DataTable, type Column } from '@/ui';
import { count, html } from './render';

interface Row {
  id: string;
  name: string;
  views: number | null;
  note: string;
}

const rows: Row[] = [
  { id: 'a', name: 'Product tour', views: 18000, note: 'Six clips' },
  { id: 'b', name: 'Worked example', views: null, note: '' },
];

const columns: Column<Row>[] = [
  { key: 'name', header: 'Creative', primary: true, cell: (row) => row.name },
  { key: 'views', header: 'Views', numeric: true, cell: (row) => row.views?.toLocaleString('en-US') },
  { key: 'note', header: 'Note', long: true, cell: (row) => row.note },
  { key: 'open', header: 'Actions', actions: true, cell: (row) => <a href={`/x/${row.id}`}>Open</a> },
];

describe('DataTable', () => {
  describe('stacked layout (default)', () => {
    const out = html(<DataTable caption="Funnel" columns={columns} rows={rows} rowKey={(row) => row.id} />);

    it('is one real table inside a container the stacking rule measures', () => {
      expect(out).toMatch(/^<div class="dt-wrap" data-table="stack"><table[^>]* class="[^"]*\bdt-stack\b/);
      expect(count(out, /<table/)).toBe(1);
      expect(out).toContain('<caption class="sr-only">Funnel</caption>');
    });

    it('labels every body cell with its column heading, for the label … value lines', () => {
      expect(count(out, /data-label="Creative"/)).toBe(2);
      expect(count(out, /data-label="Views"/)).toBe(2);
      expect(count(out, /data-label="Note"/)).toBe(2);
      // No body cell is left without a label.
      const bodyCells = count(out, /<(td|th) [^>]*class="dt-cell/);
      expect(count(out, /class="dt-cell[^"]*"[^>]* data-label="/)).toBe(bodyCells);
    });

    it('makes the primary cell the row header', () => {
      expect(out).toMatch(/<th scope="row" role="rowheader" class="dt-cell[^"]*font-semibold[^"]*" data-label="Creative"><span>Product tour<\/span><\/th>/);
    });

    it('marks action and long-text cells so the stacked layout can place them', () => {
      expect(count(out, /data-actions="true"/)).toBe(2);
      expect(count(out, /data-long="true"/)).toBe(2);
    });

    it('keeps table semantics when rows are drawn as blocks', () => {
      expect(out).toContain('role="table"');
      expect(count(out, /role="row"/)).toBe(3);
      expect(count(out, /role="columnheader"/)).toBe(4);
      expect(count(out, /role="rowheader"/)).toBe(2);
      expect(count(out, /role="cell"/)).toBe(6);
    });

    it('does not scroll sideways', () => {
      expect(out).not.toContain('overflow-x-auto');
      expect(out).not.toContain('min-width');
    });
  });

  describe('scroll layout', () => {
    const out = html(<DataTable caption="Ledger" mobile="scroll" columns={columns} rows={rows} rowKey={(row) => row.id} />);

    it('scrolls inside its own box, which is named and reachable by keyboard', () => {
      expect(out).toMatch(/^<div class="relative overflow-x-auto[^"]*" data-table="scroll" role="region" aria-label="Ledger" tabindex="0">/);
      expect(out).toContain('min-width:36rem');
      expect(out).not.toContain('dt-stack');
    });

    it('relies on native table semantics', () => {
      expect(out).not.toContain('role="table"');
      expect(out).not.toContain('role="cell"');
    });
  });

  it('renders missing values as an em dash, never as 0 or empty', () => {
    const out = html(<DataTable caption="Funnel" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    // Row b has no views and an empty note.
    expect(count(out, /<span class="text-slate">—<\/span>/)).toBe(2);
    expect(out).not.toMatch(/data-label="Views"><span>0<\/span>/);
  });

  it('right-aligns numeric columns in the mono face', () => {
    const out = html(<DataTable caption="Funnel" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    expect(out).toMatch(/<th scope="col" role="columnheader" class="dt-head eyebrow dt-right">Views<\/th>/);
    expect(out).toMatch(/class="dt-cell text-sm leading-5 text-ink dt-right num font-normal" data-label="Views"><span>18,000<\/span>/);
  });

  it('shows the empty message across the whole table when there are no rows', () => {
    const out = html(<DataTable caption="Funnel" columns={columns} rows={[]} rowKey={(row) => row.id} empty="No orders yet." footer={rows} />);
    expect(out).toMatch(/<td colSpan="4" role="cell" data-empty="true"[^>]*>No orders yet\.<\/td>/);
    expect(out).not.toContain('<tfoot');
  });

  it('adds footer rows such as a total', () => {
    const total: Row[] = [{ id: 't', name: 'Tracked total', views: 24000, note: '' }];
    const out = html(<DataTable caption="Funnel" columns={columns} rows={rows} footer={total} rowKey={(row) => row.id} />);
    expect(out).toMatch(/<tfoot role="rowgroup"><tr role="row" class="bg-mist font-semibold">.*Tracked total.*24,000.*<\/tfoot>/);
  });

  it('hides the heading of the actions column from sight but not from screen readers', () => {
    const out = html(<DataTable caption="Funnel" columns={columns} rows={rows} rowKey={(row) => row.id} />);
    expect(out).toContain('<span class="sr-only">Actions</span></th>');
  });
});
