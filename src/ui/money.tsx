import { formatMoney } from '@/lib/money';
import { cx } from './cx';

/** What a missing number looks like everywhere in the console (ARCHITECTURE §1.8). */
export const BLANK = '—';

/** Text for an amount in minor units, or the blank mark when there is no value. */
export function moneyText(minor: number | null | undefined, currency = 'USD', opts: { sign?: 'auto' | 'always' } = {}): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return BLANK;
  return formatMoney(Math.trunc(minor), currency, opts);
}

export interface MoneyProps {
  /** Amount in integer minor units (cents). `null` or `undefined` means "no value". */
  minor: number | null | undefined;
  /** ISO 4217 code. Default USD. */
  currency?: string;
  /** `always` puts a plus sign in front of positive amounts (for differences). */
  sign?: 'auto' | 'always';
  /** Explanation read out and shown on hover when the value is missing. */
  missingLabel?: string;
  className?: string;
}

/**
 * An amount of money. A missing value renders as an em dash, never as 0: "no data" and
 * "zero" are different facts. Zero itself renders as `$0.00`.
 */
export function Money({ minor, currency = 'USD', sign, missingLabel = 'No value', className }: MoneyProps) {
  const text = moneyText(minor, currency, { sign });
  if (text === BLANK) {
    return (
      <span className={cx('num text-slate', className)} title={missingLabel} data-missing="true">
        <span aria-hidden="true">{BLANK}</span>
        <span className="sr-only">{missingLabel}</span>
      </span>
    );
  }
  return <span className={cx('num whitespace-nowrap', className)}>{text}</span>;
}
