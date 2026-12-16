/**
 * The seed's own clock. Every domain call of the seed reads time through `ctx.now()`, so the
 * sample history gets fixed, repeatable dates. It only moves forward.
 */
export class DemoClock {
  private current: number;

  constructor(start: Date) {
    this.current = start.getTime();
  }

  readonly now = (): Date => new Date(this.current);

  /** Move to `date`; a date in the past leaves the clock where it is. */
  set(date: Date): void {
    this.current = Math.max(this.current, date.getTime());
  }

  advance(ms: number): void {
    this.current += Math.max(0, ms);
  }
}
