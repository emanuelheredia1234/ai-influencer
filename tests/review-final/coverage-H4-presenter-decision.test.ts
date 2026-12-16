/**
 * Review (requirements coverage, H4): "**Decide.** State spend used and remaining; request a
 * comparable follow-up within the remaining budget or hold. Check repeat performance, refunds
 * and incremental cost before reallocating spend."
 *
 * `presenterComparison` (src/server/measurement/presenters.ts) returns rows, leaders, an
 * uneven-attribution flag and fixed caveat strings. It never reads the budget: no spend used, no
 * remaining amount, and no decision between a follow-up that fits the remaining budget and a
 * hold. The portfolio page renders only those fields ("Run another comparison under matched
 * conditions before moving spend."), so the owner is never told what the follow-up may cost
 * against what is left, nor told to hold when nothing is left.
 *
 * Expected: the comparison carries the period's spend used and remaining for the compared
 * presenters' currency, and a decision: a comparable follow-up whose estimated cost fits the
 * remaining budget, or `hold` when it does not.
 */
import { describe, expect, it } from 'vitest';
import { presenterComparison } from '@/server/measurement';
import { useTestDb as attachTestDb } from '../helpers/db';
import { fixedClock } from '../helpers/factories';
import { NOW, PERIOD, seedMondayMap } from '../measurement/helpers';

attachTestDb();

describe('H4: the presenter comparison states spend and decides', () => {
  it('reports spend used and remaining and proposes a follow-up within budget or a hold', async () => {
    const { ctx } = await seedMondayMap(fixedClock(NOW));
    const cmp = (await presenterComparison(ctx, { period: PERIOD })) as unknown as Record<string, unknown>;
    const decision = (cmp.decision ?? cmp.budget) as { spentMinor?: number; remainingMinor?: number; action?: string } | undefined;
    expect(decision, 'the comparison has a budget-backed decision').toBeDefined();
    expect(typeof decision!.spentMinor).toBe('number');
    expect(typeof decision!.remainingMinor).toBe('number');
    expect(['follow_up', 'hold']).toContain(decision!.action);
  });
});
