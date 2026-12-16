/**
 * Review (requirements coverage, P4 and H3): "Testing a second presenter: keep offer, script,
 * placement and length comparable; rotate time slots" and "Compare. Match offer, placement,
 * length, time slots and creative brief."
 *
 * Nothing checks comparability: `presenterComparison` groups the funnel by presenter version and
 * names a leader from contribution, whatever the videos were. With one presenter on the product
 * tour and another on the worked example (different scripts, different angles: the measurement
 * test fixture `seedMondayMap`), it reports "<worked-example presenter> leads" by $57.40 with
 * `narrow: false`; the portfolio page shows that as a lead. The matching rule exists only as a
 * caveat sentence.
 *
 * Expected: when the compared presenters' videos differ in angle/script (or offer, placement,
 * length), the comparison says so and names no leader (or marks the lead as not comparable).
 */
import { describe, expect, it } from 'vitest';
import { presenterComparison } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { NOW, PERIOD, seedMondayMap } from '../measurement/helpers';

attachTestDb();

describe('P4/H3: a presenter lead needs comparable videos', () => {
  it('does not name a leader between presenters whose videos use different scripts', async () => {
    const { ctx, tour, worked } = await seedMondayMap(fixedClock(NOW));
    const cmp = await presenterComparison(ctx, { period: PERIOD });
    // Precondition: two presenters, each on a different angle (tour vs worked example).
    expect(tour.presenterVersionId).not.toBe(worked.presenterVersionId);
    const named = cmp.leaders.filter((l) => (l as unknown as { comparable?: boolean }).comparable !== false && !l.narrow);
    expect(named, 'a lead between a tour and a worked example is not a presenter comparison').toEqual([]);
  });
});
