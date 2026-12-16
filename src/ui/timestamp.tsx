import { formatDate, formatDateTime, formatRelative } from '@/lib/time';
import { cx } from './cx';
import { BLANK } from './money';

export interface TimestampProps {
  /** The moment. `null` or `undefined` shows the blank mark. */
  at: Date | string | null | undefined;
  /** The workspace time zone: `ctx.workspace.settings.timezone`. */
  timeZone: string;
  /** `datetime` (default) "Dec 16, 9:05 AM MST", `date` "Dec 16, 2026", `relative` "3 hours ago". */
  mode?: 'datetime' | 'date' | 'relative';
  /** Required for `relative`: the current time, from `ctx.now()`. */
  now?: Date;
  className?: string;
}

/**
 * A moment in the workspace's time zone, as a `<time>` element. Rendering on the server with
 * the workspace zone means everyone on the team reads the same clock, whatever their device.
 * The full date and time are in the tooltip.
 */
export function Timestamp({ at, timeZone, mode = 'datetime', now, className }: TimestampProps) {
  const date = at instanceof Date ? at : at ? new Date(at) : null;
  if (!date || Number.isNaN(date.getTime())) {
    return (
      <span className={cx('text-slate', className)} title="No date">
        {BLANK}
      </span>
    );
  }
  const full = formatDateTime(date, timeZone);
  const text = mode === 'date' ? formatDate(date, timeZone) : mode === 'relative' && now ? formatRelative(date, now) : full;
  return (
    <time dateTime={date.toISOString()} title={full} className={cx('whitespace-nowrap', className)}>
      {text}
    </time>
  );
}
