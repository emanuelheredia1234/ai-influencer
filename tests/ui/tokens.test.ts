import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { colors, contrastRatio } from '@/ui';

const css = readFileSync(path.resolve(import.meta.dirname, '../../src/app/globals.css'), 'utf8');

function cssColor(name: string): string | undefined {
  return css.match(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1]?.toLowerCase();
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

describe('design tokens', () => {
  it('match docs/ARCHITECTURE.md §13', () => {
    expect(colors).toMatchObject({
      ink: '#1b1740',
      violet: '#4f3db8',
      lavender: '#b8acf6',
      mint: '#a6f0cf',
      wash: '#efedfb',
      mist: '#f4f5f8',
      slate: '#4b5565',
      line: '#e3e5ec',
    });
  });

  it('are the same in the stylesheet and in code', () => {
    for (const [name, value] of Object.entries(colors)) {
      if (name === 'white') continue;
      expect(cssColor(kebab(name)), name).toBe(value);
    }
  });

  it('give body text AA contrast (4.5:1) on every surface it is used on', () => {
    const pairs: [keyof typeof colors, keyof typeof colors][] = [
      ['ink', 'white'],
      ['ink', 'mist'],
      ['ink', 'wash'],
      ['slate', 'white'],
      ['slate', 'mist'],
      ['slate', 'wash'],
      ['violet', 'white'],
      ['violet', 'wash'],
      ['violet', 'mist'],
      ['white', 'violet'],
      ['white', 'violetDeep'],
      ['white', 'ink'],
      ['lavender', 'ink'],
      ['lavender', 'inkSoft'],
      ['mint', 'ink'],
      ['white', 'inkSoft'],
      ['ink', 'mint'],
      // status chips and callouts
      ['held', 'heldTint'],
      ['review', 'reviewTint'],
      ['done', 'doneTint'],
      ['ink', 'heldTint'],
      ['ink', 'reviewTint'],
      ['ink', 'doneTint'],
      ['held', 'white'],
      ['white', 'held'],
      ['white', 'review'],
      ['slate', 'reviewTint'],
    ];
    for (const [text, surface] of pairs) {
      expect(contrastRatio(colors[text], colors[surface]), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the stylesheet honest about motion, focus and touch', () => {
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toMatch(/:focus-visible\s*{\s*outline: 2px solid var\(--color-violet\)/);
    expect(css).toMatch(/\.on-dark :focus-visible[^{]*{\s*outline-color: var\(--color-mint\)/);
    // 16 px form text: iOS zooms the page for anything smaller.
    expect(css).toMatch(/input,\s*select,\s*textarea\s*{\s*font-size: 1rem/);
  });

  it('stacks tables by their own width, not the screen width', () => {
    expect(css).toMatch(/\.dt-wrap\s*{\s*container: dt \/ inline-size/);
    expect(css).toMatch(/@container dt \(max-width: 35rem\)/);
  });
});
