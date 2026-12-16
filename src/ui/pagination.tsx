import { cx } from './cx';
import { LinkButton } from './button';

export interface PaginationProps {
  /** Link that shows the next batch, e.g. `?before=<cursor>` or `?limit=100`. Leave out at the end. */
  nextHref?: string | null;
  /** How many rows are on the page now. */
  shown: number;
  /** Total number of rows, when it is known. */
  total?: number;
  /** Plural noun for the rows, e.g. "orders". */
  noun?: string;
  className?: string;
}

/** The foot of a long list: how much is shown, and a "Load more" link while there is more. */
export function Pagination({ nextHref, shown, total, noun = 'rows', className }: PaginationProps) {
  if (shown === 0) return null;
  const count = total !== undefined ? `Showing ${shown} of ${total} ${noun}` : nextHref ? `Showing the first ${shown} ${noun}` : `All ${shown} ${noun} shown`;
  return (
    <div className={cx('flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5', className)}>
      <p className="text-sm leading-5 text-slate">{count}</p>
      {nextHref ? (
        <LinkButton href={nextHref} variant="secondary" size="sm">
          Load more
        </LinkButton>
      ) : null}
    </div>
  );
}
