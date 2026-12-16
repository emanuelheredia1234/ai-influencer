/**
 * The whole demo history, in time order on the demo clock. Each step calls the owning domain's
 * exported functions; see `historical-writes.ts` for the two kinds of rows that cannot be made
 * that way.
 */
import { cancelJob, listJobs, logActivity } from '@/server/core';
import { DEMO_NOW, DEMO_SEEDED_ACTION, TIMELINE } from './constants';
import type { Seed } from './context';
import { seedComparison } from './comparison';
import { seedLibrary } from './library';
import { createPilotCampaign, recordPilotViews, seedPilotProduction } from './pilot-creative';
import { seedPilotTraffic } from './pilot-traffic';
import { seedMondayMap } from './product';
import { createSamplePage } from './production';
import { seedQueue } from './queue';

export interface SeedSummary {
  productId: string;
  campaignId: string;
  landingPageSlug: string;
  orders: { tour: number; worked: number; unlinked: number };
}

export async function seedDemo(seed: Seed, verify: () => Promise<void> = async () => {}): Promise<SeedSummary> {
  await seed.moveTo(TIMELINE.setup);
  const mm = await seedMondayMap(seed);
  const campaign = await createPilotCampaign(seed, mm);
  const sample = await createSamplePage(seed, mm, 'monday-map-sample', { showPrice: false });

  // December: the pilot month of M5.
  const pilot = await seedPilotProduction(seed, mm, campaign, sample);
  const sales = await seedPilotTraffic(seed, pilot);
  await recordPilotViews(seed, pilot);

  // The example library of L2 and the owner's queue of Q3.
  await seedLibrary(seed, mm);
  await seedQueue(seed, { mm, pilot, sales });

  await finishSeed(seed, verify);
  return {
    productId: mm.product.id,
    campaignId: campaign.id,
    landingPageSlug: pilot.page.slug,
    orders: { tour: sales.tourOrderIds.length, worked: sales.workedOrderIds.length, unlinked: sales.unlinkedOrderIds.length },
  };
}

/** The H1 presenter comparison, in its own sample workspace. */
export async function seedComparisonDemo(seed: Seed, verify: () => Promise<void> = async () => {}): Promise<{ campaignId: string }> {
  const comparison = await seedComparison(seed);
  await finishSeed(seed, verify);
  return { campaignId: comparison.campaign.id };
}

/**
 * Close the sample history: the clock moves to DEMO_NOW (running what became due), then every
 * job of the sample that is still waiting is cancelled and the completion entry is written.
 *
 * A sample is a fixed record: nothing may run in it later on the real clock. What would be
 * left otherwise: platform view imports (the simulator would replace the fixed view counts)
 * and order-feed watches due after DEMO_NOW (they would raise "The order feed went quiet"
 * once the real clock passes them, adding a fourth item to the Q3 queue).
 */
async function finishSeed(seed: Seed, verify: () => Promise<void>): Promise<void> {
  await seed.moveTo(DEMO_NOW);
  for (let round = 0; round < 20; round++) {
    const pending = await listJobs(seed.ctx, { status: ['queued', 'held'], limit: 200 });
    if (pending.length === 0) break;
    for (const job of pending) await cancelJob(seed.ctx, job.id, SAMPLE_JOB_CANCEL_REASON);
  }
  // Nothing of the sample may have run on the real clock (see DemoSeedInterferenceError).
  await verify();
  await logActivity(seed.ctx, {
    workflow: 'system',
    action: DEMO_SEEDED_ACTION,
    summary: 'Sample data created: every figure in this workspace is simulated.',
    detail: { sample: true, clock: DEMO_NOW.toISOString() },
  });
}

const SAMPLE_JOB_CANCEL_REASON = 'Sample data: the sample is a fixed record, nothing runs in it after it is created.';
