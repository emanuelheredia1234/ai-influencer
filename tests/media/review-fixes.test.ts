/**
 * Behavior around the review fixes that the review tests do not pin down on their own.
 */
import { describe, expect, it } from 'vitest';
import { ValidationError } from '@/lib/errors';
import { isPublicAddress, renderStill, resolveVideoSpec, zipEntryNames, type VideoSpec } from '@/server/media';

function spec(label: string, presenter?: VideoSpec['presenter']): VideoSpec {
  return {
    disclosure: { label },
    ...(presenter ? { presenter } : {}),
    crossfadeMs: 0,
    scenes: [{ id: 's1', durationMs: 1000, background: 'wash', headline: 'Monday Map' }],
  };
}

describe('disclosure label and presenter plate', () => {
  it('refuses text the video fonts cannot draw, naming the field', () => {
    expect(() => resolveVideoSpec(spec('Реклама'))).toThrow(ValidationError);
    expect(() => resolveVideoSpec(spec('Реклама'))).toThrow(/disclosure\.label/);
    expect(() => resolveVideoSpec(spec('Ad', { name: '小明' }))).toThrow(/presenter\.name/);
    expect(() => resolveVideoSpec(spec('Ad', { name: 'Mia', badge: 'ИИ' }))).toThrow(/presenter\.badge/);
  });

  it('accepts accented Latin text and characters with a plain stand-in', () => {
    expect(() => resolveVideoSpec(spec('Publicité • présentatrice IA — “Mia” → ✓', { name: 'Zoë Ødegård', badge: 'AI' }))).not.toThrow();
  });

  it('draws the longest labels in full, wrapped, for wide letters and long words too', async () => {
    for (const label of ['W'.repeat(80), `${'WWWWWWWWW '.repeat(8)}`.trim(), 'Paid ad • AI presenter '.repeat(4).slice(0, 80)]) {
      const png = await renderStill(spec(label), 0, { width: 108 });
      expect(png.length).toBeGreaterThan(0);
    }
  }, 60_000);

  it('the last character of a label that needs three lines is on the frame', async () => {
    const a = await renderStill(spec(`${'W'.repeat(79)}A`), 0);
    const b = await renderStill(spec(`${'W'.repeat(79)}V`), 0);
    expect(a.equals(b)).toBe(false);
  }, 30_000);
});

describe('IPv6 address rule', () => {
  it('allows global unicast only', () => {
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    for (const address of ['::1', '::', '::127.0.0.1', '::a9fe:a9fe', '::ffff:10.0.0.1', 'fe80::1', 'fc00::1', 'ff02::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '100::1']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
});

describe('zip entry names', () => {
  it('renames the file, never the folder, whichever comes first', () => {
    expect(zipEntryNames([{ name: 'notes' }, { name: 'notes/today.txt' }])).toEqual(['notes (2)', 'notes/today.txt']);
    expect(zipEntryNames([{ name: 'Notes/today.txt' }, { name: 'notes' }, { name: 'notes/a/b.txt' }, { name: 'notes/a' }])).toEqual([
      'Notes/today.txt',
      'notes (2)',
      'notes/a/b.txt',
      'notes/a (2)',
    ]);
  });
});
