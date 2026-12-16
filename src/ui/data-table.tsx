import type { ReactNode } from 'react';
import { cx } from './cx';

export interface Column<T> {
  /** Stable key for React. */
  key: string;
  /** Column heading. Keep it to one or two words: on a phone it becomes the cell's label. */
  header: string;
  /** What to show for one row. Return `null` or `undefined` for "no value". */
  cell: (row: T) => ReactNode;
  /** Numbers: right-aligned in the mono face with digits of equal width. */
  numeric?: boolean;
  align?: 'left' | 'right';
  /**
   * The cell that names the row (one per table, usually the first). It is the row header,
   * and in the stacked phone layout it is shown as the row's heading without a label.
   */
  primary?: boolean;
  /** The cell that holds the row's button or link. Stacked, it sits on its own line. */
  actions?: boolean;
  /** Free text of a sentence or more. Stacked, the text goes under its label instead of beside it. */
  long?: boolean;
  /** Extra classes for the column's cells, e.g. a width. */
  className?: string;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Names the table for assistive technology; also labels the scroll area. */
  caption: string;
  /**
   * How the table fits a narrow space. `stack` (default): when its box is narrower than
   * 35rem (a phone, or a tight column) each row becomes a block of "label … value" lines.
   * `scroll`: the table keeps its shape and scrolls sideways inside its own box, for tables
   * that are read across (a funnel, a ledger).
   */
  mobile?: 'stack' | 'scroll';
  /** Rows for the foot of the table, e.g. a total. Same columns. */
  footer?: T[];
  /** Shown instead of rows when there are none: usually an EmptyState. */
  empty?: ReactNode;
  /** Minimum table width in `scroll` mode. Default 36rem. */
  minWidth?: string;
  className?: string;
}

const BLANK = '—';

function cellContent(value: ReactNode): ReactNode {
  return value === null || value === undefined || value === '' ? <span className="text-slate">{BLANK}</span> : value;
}

/**
 * A table that stays usable at 360 px. Put it in a `<Card padded={false}>`.
 *
 * It is one real `<table>` in both layouts, so headers, row headers and the caption work for
 * screen readers; the stacked layout is CSS only (`.dt-stack` in globals.css). Missing values
 * render as an em dash.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  mobile = 'stack',
  footer,
  empty,
  minWidth = '36rem',
  className,
}: DataTableProps<T>) {
  const stacked = mobile === 'stack';
  // Stacked rows are drawn with `display: block`, which makes some browsers drop the table
  // semantics. Explicit roles keep them.
  const role = (name: string) => (stacked ? name : undefined);

  const renderRow = (row: T, key: string, foot: boolean) => (
    <tr key={key} role={role('row')} className={cx(foot ? 'bg-mist font-semibold' : 'even:bg-mist/60')}>
      {columns.map((column) => {
        const right = column.align === 'right' || (column.numeric && column.align !== 'left');
        const classes = cx(
          'dt-cell text-sm leading-5 text-ink',
          right && 'dt-right',
          column.numeric && 'num',
          column.primary ? 'font-semibold' : 'font-normal',
          column.className,
        );
        const shared = {
          className: classes,
          'data-label': column.header,
          'data-actions': column.actions ? 'true' : undefined,
          'data-long': column.long ? 'true' : undefined,
        };
        const content = <span>{cellContent(column.cell(row))}</span>;
        return column.primary ? (
          <th key={column.key} scope="row" role={role('rowheader')} {...shared}>
            {content}
          </th>
        ) : (
          <td key={column.key} role={role('cell')} {...shared}>
            {content}
          </td>
        );
      })}
    </tr>
  );

  const table = (
    <table
      role={role('table')}
      className={cx('w-full border-collapse', stacked && 'dt-stack', !stacked && 'whitespace-nowrap')}
      style={stacked ? undefined : { minWidth }}
    >
      <caption className="sr-only">{caption}</caption>
      <thead role={role('rowgroup')}>
        <tr role={role('row')} className="bg-ink text-white">
          {columns.map((column) => {
            const right = column.align === 'right' || (column.numeric && column.align !== 'left');
            return (
              <th key={column.key} scope="col" role={role('columnheader')} className={cx('dt-head eyebrow', right && 'dt-right', column.className)}>
                {column.actions ? <span className="sr-only">{column.header}</span> : column.header}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody role={role('rowgroup')}>
        {rows.length === 0 ? (
          <tr role={role('row')}>
            <td colSpan={columns.length} role={role('cell')} data-empty="true" className="dt-cell text-sm leading-5 text-slate">
              {empty ?? 'Nothing to show yet.'}
            </td>
          </tr>
        ) : (
          rows.map((row) => renderRow(row, rowKey(row), false))
        )}
      </tbody>
      {footer && footer.length > 0 && rows.length > 0 ? (
        <tfoot role={role('rowgroup')}>{footer.map((row, index) => renderRow(row, `foot-${index}`, true))}</tfoot>
      ) : null}
    </table>
  );

  if (stacked) {
    return (
      <div className={cx('dt-wrap', className)} data-table="stack">
        {table}
      </div>
    );
  }
  return (
    // Focusable so the sideways scroll also works from the keyboard.
    <div className={cx('relative overflow-x-auto overscroll-x-contain', className)} data-table="scroll" role="region" aria-label={caption} tabIndex={0}>
      {table}
    </div>
  );
}
