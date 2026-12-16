import type { ReactNode } from 'react';
import { cx } from './cx';
import { BLANK } from './money';

export interface KeyValueRow {
  label: string;
  /** `null`, `undefined` or an empty string shows the blank mark. */
  value: ReactNode;
  /** A line under the value: where it came from, or what it means. */
  hint?: ReactNode;
}

/**
 * A list of facts about one record. Label and value sit side by side from 640 px and stack
 * on a phone, so long values never squeeze.
 */
export function KeyValueRows({ rows, className }: { rows: KeyValueRow[]; className?: string }) {
  return (
    <dl className={cx('divide-y divide-line', className)}>
      {rows.map((row) => {
        const missing = row.value === null || row.value === undefined || row.value === '';
        return (
          <div key={row.label} className="grid gap-0.5 py-2.5 sm:grid-cols-[minmax(8rem,14rem)_1fr] sm:gap-4">
            <dt className="eyebrow pt-0.5 text-slate">{row.label}</dt>
            <dd className="min-w-0 text-[0.9375rem] leading-6 text-ink [overflow-wrap:anywhere]">
              {missing ? <span className="text-slate" title="No value">{BLANK}</span> : row.value}
              {row.hint ? <div className="text-sm leading-5 text-slate">{row.hint}</div> : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
