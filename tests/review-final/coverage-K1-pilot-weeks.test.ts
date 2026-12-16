/**
 * Review (requirements coverage, K1 and I1): the blueprint's four-week pilot is a schedule,
 *
 *   Week 1 Baseline: two product tours and one worked example after review.
 *   Week 2 Compare: one tour, two worked examples.
 *   Week 3 Investigate: two tours, one worked example.
 *   Week 4 Decide: one tour, two worked examples; close the reporting window after the
 *   seven-day click period and refresh for later refunds.
 *
 * and I1 gives each offer its own reporting window. The coordinator plan stored on the campaign
 * (`CampaignPlan`: priorities, cost ceiling, reason, stop date) has no weeks, no per-week mix and
 * no reporting window; nothing in src/ mentions a reporting window. The plan only says "five
 * more of each over four weeks".
 *
 * Expected: the preview's plan (or the campaign) carries the four weeks with their tour /
 * worked-example mix and the date the reporting window closes (stop date + 7-day click period).
 */
import { describe, expect, it } from 'vitest';
import { getCampaign } from '@/server/creative';
import { useTestDb as attachTestDb } from '../helpers/db';
import { runPreview, setupPlanner } from '../operations/helpers';

describe('K1: the four-week pilot plan', () => {
  attachTestDb();

  it('the campaign plan schedules weeks 1–4 with their mix and a reporting window that closes after the click period', async () => {
    const m = await setupPlanner();
    const run = await runPreview(m.ctx, m.clock, {
      productId: m.product.id,
      offerVersionId: m.offer.id,
      presenterChoice: 'template:organizer',
      primaryOutcome: 'sales',
      budgetCapMinor: 3000,
    });
    expect(run.status).toBe('ready');
    const campaign = (await getCampaign(m.ctx, run.campaignId!))!;
    const plan = campaign.plan as unknown as Record<string, unknown>;

    const weeks = (plan.weeks ?? plan.schedule) as { productTours?: number; workedExamples?: number }[] | undefined;
    expect(weeks, 'the plan has a week-by-week pilot schedule').toBeDefined();
    expect(weeks!.map((w) => [w.productTours, w.workedExamples])).toEqual([
      [2, 1],
      [1, 2],
      [2, 1],
      [1, 2],
    ]);
    expect(plan.reportingWindowClosesOn ?? plan.reportingWindowEnd, 'the plan says when the reporting window closes').toBeDefined();
  });
});
