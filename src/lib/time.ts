/** Time helpers. Domain code takes "now" from `ctx.now()`; these functions are pure. */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

export function addDays(date: Date, days: number): Date {
  return addMs(date, days * DAY);
}

function partsInZone(date: Date, timeZone: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const out: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

function safeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** Reporting period `YYYY-MM` of a moment, in the workspace timezone. */
export function periodOf(date: Date, timeZone = 'UTC'): string {
  const p = partsInZone(date, safeZone(timeZone));
  return `${p.year}-${p.month}`;
}

/** `2026-12` → `2027-01`. */
export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

export function isPeriod(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/** `2026-12` → `December 2026`. */
export function formatPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(y, m - 1, 1)),
  );
}

/** Local weekday (0 = Sunday) and hour of a moment in a timezone. */
export function localDayHour(date: Date, timeZone = 'UTC'): { day: number; hour: number } {
  const p = partsInZone(date, safeZone(timeZone));
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return { day: Math.max(0, days.indexOf(p.weekday ?? 'Sun')), hour: Number(p.hour) % 24 };
}

export function formatDate(date: Date | null | undefined, timeZone = 'UTC'): string {
  if (!date) return '—';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone(timeZone),
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

export function formatDateTime(date: Date | null | undefined, timeZone = 'UTC'): string {
  if (!date) return '—';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeZone(timeZone),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

/** "3 min ago", "in 2 days". */
export function formatRelative(date: Date, now: Date): string {
  const diff = date.getTime() - now.getTime();
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat('en-US', { numeric: 'auto' });
  if (abs < MINUTE) return 'just now';
  if (abs < HOUR) return rtf.format(Math.round(diff / MINUTE), 'minute');
  if (abs < DAY) return rtf.format(Math.round(diff / HOUR), 'hour');
  return rtf.format(Math.round(diff / DAY), 'day');
}
