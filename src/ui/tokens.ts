/**
 * Design tokens (docs/ARCHITECTURE.md §13) for code that needs a color outside CSS, such as
 * an inline SVG or a canvas. Styles use the Tailwind names (`bg-ink`, `text-violet`, …) that
 * `src/app/globals.css` defines from the same values.
 */
export const colors = {
  ink: '#1b1740',
  violet: '#4f3db8',
  lavender: '#b8acf6',
  mint: '#a6f0cf',
  wash: '#efedfb',
  mist: '#f4f5f8',
  slate: '#4b5565',
  line: '#e3e5ec',
  violetDeep: '#3f2f9c',
  inkSoft: '#2a2559',
  held: '#9b1c1c',
  heldTint: '#fde8e8',
  heldLine: '#f3b4b4',
  review: '#7a4d00',
  reviewTint: '#fdf1d3',
  reviewLine: '#ecd08c',
  done: '#0b5d3f',
  doneTint: '#ddf8ec',
  doneLine: '#9fe3c4',
  white: '#ffffff',
} as const;

export type ColorToken = keyof typeof colors;

function channel(hex: string, at: number): number {
  const value = parseInt(hex.slice(at, at + 2), 16) / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a `#rrggbb` color. */
export function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

/** WCAG contrast ratio of two `#rrggbb` colors (1 to 21). AA body text needs 4.5. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
