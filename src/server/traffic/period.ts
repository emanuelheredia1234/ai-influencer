import { ValidationError } from '@/lib/errors';
import { isPeriod } from '@/lib/time';

/** Offset of a time zone from UTC at one instant, in ms (positive east of Greenwich). */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

function localMidnightUtc(year: number, monthIndex: number, timeZone: string): Date {
  const guess = Date.UTC(year, monthIndex, 1);
  let instant = guess - zoneOffsetMs(new Date(guess), timeZone);
  // Second pass settles a daylight-saving change between the guess and the answer.
  instant = guess - zoneOffsetMs(new Date(instant), timeZone);
  return new Date(instant);
}

/** `[start, end)` of a `YYYY-MM` period in the workspace time zone. */
export function periodBounds(period: string, timeZone: string): { start: Date; end: Date } {
  if (!isPeriod(period)) throw new ValidationError('A period looks like 2026-12.');
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  const [y, m] = period.split('-').map(Number) as [number, number];
  const start = localMidnightUtc(y, m - 1, zone);
  const end = m === 12 ? localMidnightUtc(y + 1, 0, zone) : localMidnightUtc(y, m, zone);
  return { start, end };
}
