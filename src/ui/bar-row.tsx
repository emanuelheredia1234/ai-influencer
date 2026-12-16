import type { ReactNode } from 'react';
import { cx } from './cx';

export type BarTone = 'violet' | 'lavender' | 'mint' | 'ink' | 'held' | 'review';

const FILL: Record<BarTone, string> = {
  violet: 'bg-violet',
  lavender: 'bg-lavender',
  mint: 'bg-mint',
  ink: 'bg-ink',
  held: 'bg-held',
  review: 'bg-review',
};

function share(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(100, Math.max(0, (value / max) * 100));
}

export interface BarRowProps {
  label: ReactNode;
  /** The number the bar is drawn from. `null` draws no bar and shows the blank mark. */
  value: number | null | undefined;
  /** The value that fills the whole width (usually the largest value in the group). */
  max: number;
  /** The number as text, e.g. a Money element. */
  display: ReactNode;
  tone?: BarTone;
  /** A line under the label: what the figure includes. */
  note?: ReactNode;
  className?: string;
}

/**
 * One labeled horizontal bar; stack several to compare a few amounts. The number is always
 * printed, so the chart reads the same without color or exact bar lengths.
 */
export function BarRow({ label, value, max, display, tone = 'violet', note, className }: BarRowProps) {
  const missing = value === null || value === undefined || !Number.isFinite(value);
  return (
    <div className={cx('py-2', className)}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 text-sm font-medium leading-5 text-ink">{label}</span>
        <span className="num flex-none text-sm font-medium text-ink">{missing ? '—' : display}</span>
      </div>
      <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-mist" aria-hidden="true">
        {missing ? null : <div className={cx('h-full rounded-full', FILL[tone])} style={{ width: `${share(value, max)}%` }} />}
      </div>
      {note ? <p className="mt-1 text-xs leading-4 text-slate">{note}</p> : null}
    </div>
  );
}

export interface MeterSegment {
  label: string;
  value: number;
  tone?: BarTone;
}

export interface MeterProps {
  /** What is being measured, e.g. "Operating limit, December 2026". */
  label: string;
  /** The ceiling, e.g. the monthly cap in minor units. */
  max: number;
  /** Committed parts, drawn left to right, e.g. fixed tools, reserved, spent. */
  segments: MeterSegment[];
  /** Turns a number into text, e.g. `(v) => formatMoney(v, 'USD')`. Default: the plain number. */
  format?: (value: number) => string;
  /** Name of what is left, e.g. "Uncommitted". */
  remainderLabel?: string;
  className?: string;
}

/**
 * A budget bar: how much of a limit is committed, by part, and how much is left. The legend
 * lists every part with its amount; when the parts exceed the limit it says by how much.
 */
export function Meter({ label, max, segments, format = String, remainderLabel = 'Left', className }: MeterProps) {
  const used = segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0);
  const left = max - used;
  const over = left < 0;
  const scale = Math.max(max, used, 1);
  const summary = over
    ? `${format(used)} of ${format(max)} committed, ${format(-left)} over the limit`
    : `${format(used)} of ${format(max)} committed, ${format(left)} ${remainderLabel.toLowerCase()}`;
  return (
    <div className={className} data-over={over ? 'true' : undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-sm font-semibold leading-5 text-ink">{label}</span>
        <span className={cx('text-sm leading-5 tabular-nums', over ? 'font-semibold text-held' : 'text-slate')}>{summary}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(used, max)}
        aria-valuetext={summary}
        className={cx('mt-2 flex h-3 overflow-hidden rounded-full bg-mist', over && 'ring-2 ring-held')}
      >
        {segments.map((segment, index) =>
          segment.value > 0 ? (
            <div
              key={segment.label}
              className={cx('h-full', FILL[segment.tone ?? (['ink', 'violet', 'lavender', 'mint'] as const)[index % 4]!], index > 0 && 'border-l border-white')}
              style={{ width: `${share(segment.value, scale)}%` }}
            />
          ) : null,
        )}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm leading-5 text-slate">
        {segments.map((segment, index) => (
          <li key={segment.label} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className={cx('inline-block size-2.5 rounded-sm', FILL[segment.tone ?? (['ink', 'violet', 'lavender', 'mint'] as const)[index % 4]!])} />
            {segment.label} <span className="num text-ink">{format(segment.value)}</span>
          </li>
        ))}
        <li className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block size-2.5 rounded-sm border border-slate/40 bg-mist" />
          {over ? 'Over the limit' : remainderLabel} <span className={cx('num', over ? 'font-semibold text-held' : 'text-ink')}>{format(Math.abs(left))}</span>
        </li>
      </ul>
    </div>
  );
}
