import Link from 'next/link';
import { formatPeriod, isPeriod, nextPeriod } from '@/lib/time';
import type { Ctx } from '@/server/core';
import { currentPeriod, previousPeriod } from '@/server/measurement';
import { Icon } from '@/ui';

type Params = Record<string, string | string[] | undefined>;

/** The `?period=YYYY-MM` of a page, or the current month (a sample's own month, see `currentPeriod`). */
export async function periodParam(ctx: Ctx, params: Params): Promise<{ period: string; current: string }> {
  const raw = Array.isArray(params.period) ? params.period[0] : params.period;
  const current = await currentPeriod(ctx);
  return { period: raw && isPeriod(raw) ? raw : current, current };
}

/** Previous / next month links for a report page. Months after the current one are not offered. */
export function PeriodNav({ basePath, period, current }: { basePath: string; period: string; current: string }) {
  const prev = previousPeriod(period);
  const next = nextPeriod(period);
  const linkClass = 'inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm font-medium text-violet hover:bg-wash pointer-fine:min-h-9';
  return (
    <nav aria-label="Month" className="flex items-center gap-1">
      <Link href={`${basePath}?period=${prev}`} className={linkClass} aria-label={`Previous month, ${formatPeriod(prev)}`}>
        <Icon name="chevronLeft" size={16} />
        {formatPeriod(prev).split(' ')[0]}
      </Link>
      <span className="num px-1 text-sm text-ink" aria-current="page">
        {formatPeriod(period)}
      </span>
      {period < current ? (
        <Link href={`${basePath}?period=${next}`} className={linkClass} aria-label={`Next month, ${formatPeriod(next)}`}>
          {formatPeriod(next).split(' ')[0]}
          <Icon name="chevronRight" size={16} />
        </Link>
      ) : null}
    </nav>
  );
}
