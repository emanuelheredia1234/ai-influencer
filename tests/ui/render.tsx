import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/** Render a component to plain HTML, as the server would. */
export function html(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

/** Number of non-overlapping matches. */
export function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))].length;
}

/** The opening tag of the element with this id, whatever order its attributes are in. */
export function tagWithId(markup: string, id: string): string {
  const match = markup.match(new RegExp(`<[a-z]+(?=[^>]* id="${id}")[^>]*>`));
  if (!match) throw new Error(`No element with id "${id}" in the markup.`);
  return match[0];
}
