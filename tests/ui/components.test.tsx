import { describe, expect, it } from 'vitest';
import {
  BarRow,
  Button,
  Callout,
  Card,
  EmptyState,
  ICON_NAMES,
  Icon,
  KeyValueRows,
  LinkButton,
  Meter,
  NumberedSteps,
  PageHeader,
  PageSkeleton,
  Pagination,
  SampleBanner,
  StatTiles,
  Stepper,
  Tabs,
  Timestamp,
} from '@/ui';
import { count, html } from './render';

describe('Button', () => {
  it('does not submit a form unless asked to', () => {
    expect(html(<Button>Save</Button>)).toMatch(/^<button type="button"/);
    expect(html(<Button type="submit">Save</Button>)).toMatch(/^<button type="submit"/);
  });

  it('keeps a 44 px touch target in both sizes', () => {
    expect(html(<Button>Save</Button>)).toContain('min-h-11');
    const small = html(<Button size="sm">Save</Button>);
    expect(small).toContain('min-h-11');
    expect(small).toContain('pointer-fine:min-h-9');
  });

  it('while pending is disabled, busy, and says what is happening', () => {
    const out = html(
      <Button pending pendingLabel="Saving…">
        Save
      </Button>,
    );
    expect(out).toContain('disabled=""');
    expect(out).toContain('aria-busy="true"');
    expect(out).toContain('<span>Saving…</span>');
    expect(out).toContain('class="spinner"');
    expect(out).not.toContain('<span>Save</span>');
  });

  it('has the four variants', () => {
    expect(html(<Button variant="primary">A</Button>)).toContain('bg-violet');
    expect(html(<Button variant="secondary">A</Button>)).toContain('bg-white');
    expect(html(<Button variant="quiet">A</Button>)).toContain('text-violet');
    expect(html(<Button variant="danger">A</Button>)).toContain('bg-held');
  });

  it('LinkButton is a link, and marks links that leave the app', () => {
    expect(html(<LinkButton href="/app/products">Products</LinkButton>)).toMatch(/^<a [^>]*href="\/app\/products"/);
    const external = html(
      <LinkButton href="https://example.test/checkout" external>
        Open checkout
      </LinkButton>,
    );
    expect(external).toContain('target="_blank"');
    expect(external).toContain('rel="noopener noreferrer"');
    expect(external).toContain('<title>opens in a new tab</title>');
  });
});

describe('PageHeader and Card', () => {
  it('renders one h1, the eyebrow, the description and a back link', () => {
    const out = html(
      <PageHeader eyebrow="Products" title="Monday Map" description="A six-page planner." back={{ href: '/app/products', label: 'Products' }} actions={<Button>Edit</Button>} />,
    );
    expect(count(out, /<h1/)).toBe(1);
    expect(out).toContain('>Monday Map</h1>');
    expect(out).toMatch(/<p class="eyebrow text-slate[^"]*">Products<\/p>/);
    expect(out).toContain('A six-page planner.');
    expect(out).toMatch(/<a [^>]*href="\/app\/products"/);
  });

  it('Card uses an h2 so page headings stay in order', () => {
    const out = html(<Card title="Sources">Body</Card>);
    expect(out).toMatch(/^<section /);
    expect(out).toContain('>Sources</h2>');
  });
});

describe('StatTiles and KeyValueRows', () => {
  it('pair each label with its value in a description list', () => {
    const out = html(<StatTiles tiles={[{ label: 'Paid orders', value: '18', hint: '16 linked', evidence: 'observed' }]} />);
    expect(out).toMatch(/^<dl /);
    expect(out).toMatch(/<dt [^>]*>Paid orders<\/dt>/);
    expect(out).toContain('>18</div>');
    expect(out).toContain('16 linked');
    expect(out).toContain('data-evidence="observed"');
  });

  it('show an em dash for a missing value, not 0', () => {
    const tiles = html(<StatTiles tiles={[{ label: 'Visits', value: null }]} />);
    expect(tiles).toContain('<span title="No value">—</span>');
    expect(tiles).not.toMatch(/>0</);
    const rows = html(<KeyValueRows rows={[{ label: 'Renewal terms', value: null }, { label: 'Price', value: '$12.00' }]} />);
    expect(count(rows, /—/)).toBe(1);
    expect(rows).toContain('$12.00');
  });
});

describe('Callout', () => {
  it('is silent by default and announces itself only when asked', () => {
    expect(html(<Callout title="Preview only" />)).not.toContain('role=');
    expect(html(<Callout tone="held" live="assertive" title="Held" />)).toContain('role="alert"');
    expect(html(<Callout tone="success" live="polite" title="Saved" />)).toContain('role="status"');
  });

  it('has the four tones', () => {
    for (const tone of ['info', 'warning', 'held', 'success'] as const) {
      expect(html(<Callout tone={tone} title="x" />)).toContain(`data-tone="${tone}"`);
    }
  });
});

describe('BarRow and Meter', () => {
  it('BarRow always prints the number next to the bar', () => {
    const out = html(<BarRow label="Worked example" value={9850} max={9850} display="$98.50" />);
    expect(out).toContain('$98.50');
    expect(out).toContain('width:100%');
    const half = html(<BarRow label="Product tour" value={4925} max={9850} display="$49.25" />);
    expect(half).toContain('width:50%');
  });

  it('BarRow draws no bar and a dash when there is no value', () => {
    const out = html(<BarRow label="Skeptic" value={null} max={9850} display={null} />);
    expect(out).toContain('—');
    expect(out).not.toContain('width:');
  });

  const usd = (minor: number) => `$${(minor / 100).toFixed(2)}`;

  it('Meter states what is committed and what is left', () => {
    const out = html(
      <Meter
        label="Operating limit"
        max={9900}
        format={usd}
        remainderLabel="Uncommitted"
        segments={[
          { label: 'Fixed tools', value: 3000 },
          { label: 'Clips', value: 3000 },
        ]}
      />,
    );
    expect(out).toContain('$60.00 of $99.00 committed, $39.00 uncommitted');
    expect(out).toContain('role="meter"');
    expect(out).toContain('aria-valuenow="6000"');
    expect(out).toContain('aria-valuemax="9900"');
    expect(out).not.toContain('data-over');
    expect(out).toMatch(/Uncommitted <span class="num text-ink">\$39\.00<\/span>/);
  });

  it('Meter says so when the plan exceeds the limit, and never reports more than the limit as used', () => {
    const out = html(<Meter label="Operating limit" max={9900} format={usd} segments={[{ label: 'Planned work', value: 16500 }]} />);
    expect(out).toContain('data-over="true"');
    expect(out).toContain('$165.00 of $99.00 committed, $66.00 over the limit');
    expect(out).toContain('aria-valuenow="9900"');
    expect(out).toContain('Over the limit');
  });
});

describe('steps', () => {
  it('NumberedSteps is an ordered list', () => {
    const out = html(<NumberedSteps steps={[{ title: 'Read the sources' }, { title: 'Review the claims', body: 'One by one.' }]} />);
    expect(out).toMatch(/^<ol /);
    expect(count(out, /<li /)).toBe(2);
  });

  it('Stepper marks the current step and spells out every state', () => {
    const out = html(
      <Stepper
        steps={[
          { label: 'Sources', state: 'done' },
          { label: 'Script', state: 'current' },
          { label: 'Render', state: 'held', detail: 'Waiting for budget' },
          { label: 'Export', state: 'todo' },
        ]}
      />,
    );
    expect(count(out, /aria-current="step"/)).toBe(1);
    expect(out).toMatch(/aria-current="step" data-state="current"/);
    expect(out).toContain('<span class="sr-only"> (Done)</span>');
    expect(out).toContain('<span class="sr-only"> (On hold)</span>');
    expect(out).toContain('Waiting for budget');
  });
});

describe('Tabs and Pagination', () => {
  it('Tabs are links, with the current one marked', () => {
    const out = html(
      <Tabs
        label="Product sections"
        current="/app/products/p1/claims"
        items={[
          { href: '/app/products/p1', label: 'Record' },
          { href: '/app/products/p1/claims', label: 'Claims', count: 4 },
        ]}
      />,
    );
    expect(out).toMatch(/^<nav aria-label="Product sections"/);
    expect(count(out, /<a /)).toBe(2);
    expect(count(out, /aria-current="page"/)).toBe(1);
    expect(out).toMatch(/aria-current="page"[^>]*href="\/app\/products\/p1\/claims"|href="\/app\/products\/p1\/claims"[^>]*aria-current="page"/);
    expect(out).not.toContain('<button');
  });

  it('Pagination offers "Load more" only while there is more', () => {
    const more = html(<Pagination shown={50} total={120} noun="orders" nextHref="/app/orders?limit=100" />);
    expect(more).toContain('Showing 50 of 120 orders');
    expect(more).toMatch(/<a [^>]*href="\/app\/orders\?limit=100"[^>]*>.*Load more/);
    const end = html(<Pagination shown={12} noun="orders" />);
    expect(end).toContain('All 12 orders shown');
    expect(end).not.toContain('Load more');
    expect(html(<Pagination shown={0} />)).toBe('');
  });
});

describe('Timestamp', () => {
  const at = new Date('2026-12-16T16:05:00Z');

  it('shows the moment in the workspace time zone, with a machine-readable value', () => {
    const denver = html(<Timestamp at={at} timeZone="America/Denver" />);
    expect(denver).toContain('dateTime="2026-12-16T16:05:00.000Z"');
    expect(denver).toMatch(/Dec 16, 9:05\sAM MST/);
    const tokyo = html(<Timestamp at={at} timeZone="Asia/Tokyo" mode="date" />);
    expect(tokyo).toContain('>Dec 17, 2026</time>');
  });

  it('accepts an ISO string and can show relative time', () => {
    const out = html(<Timestamp at="2026-12-16T13:05:00Z" timeZone="UTC" mode="relative" now={at} />);
    expect(out).toContain('>3 hours ago</time>');
  });

  it('shows a dash for a missing or unreadable date', () => {
    expect(html(<Timestamp at={null} timeZone="UTC" />)).toContain('—');
    expect(html(<Timestamp at="not a date" timeZone="UTC" />)).toContain('—');
    expect(html(<Timestamp at={null} timeZone="UTC" />)).not.toContain('<time');
  });
});

describe('small pieces', () => {
  it('SampleBanner says the data is simulated', () => {
    const out = html(<SampleBanner />);
    expect(out).toContain('Sample data');
    expect(out).toMatch(/simulated/i);
    expect(out).toContain('role="note"');
  });

  it('EmptyState says what belongs here and offers one next step', () => {
    const out = html(
      <EmptyState title="No orders yet" action={<LinkButton href="/app/links">Create a link</LinkButton>}>
        Orders appear after the first paid checkout.
      </EmptyState>,
    );
    expect(out).toContain('>No orders yet</h2>');
    expect(out).toContain('Orders appear after the first paid checkout.');
    expect(count(out, /<a /)).toBe(1);
  });

  it('icons are decorative unless given a name', () => {
    expect(html(<Icon name="home" />)).toContain('aria-hidden="true"');
    const named = html(<Icon name="alert" title="Warning" />);
    expect(named).toContain('role="img"');
    expect(named).toContain('<title>Warning</title>');
    expect(named).not.toContain('aria-hidden');
    for (const name of ICON_NAMES) expect(html(<Icon name={name} />), name).toMatch(/<(path|circle|rect) /);
  });

  it('PageSkeleton tells assistive technology that the page is loading', () => {
    const out = html(<PageSkeleton label="Loading the page" />);
    expect(out).toMatch(/^<div role="status" aria-busy="true"><span class="sr-only">Loading the page<\/span>/);
  });
});
