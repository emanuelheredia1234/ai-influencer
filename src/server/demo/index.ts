/**
 * Demo workspace: the "Monday Map" sample campaign and the portfolio examples from the
 * blueprint, seeded once and labeled SAMPLE DATA on every screen (REQUIREMENTS M5, B2, B4, H1,
 * L2, Q2, Q3, I3).
 *
 * Two sample workspaces: "Monday Map (sample)" (the December pilot, the owner queue and the
 * example library) and "Presenter comparison (sample)" (H1, kept apart because the measurement
 * funnel carries a video's lifetime platform views into every later month).
 *
 * They are created with `isDemo = true`, which makes every provider its simulator (no key, no
 * network, no real post, payment or message) whatever the environment holds. Their history is
 * written on a fixed clock that stops at DEMO_NOW, so the figures are the same on every
 * machine. Real accounts see them as viewers only.
 */
import { errorMessage } from '@/lib/errors';
import { logActivity } from '@/server/core';
import { registerAll } from '@/server/register';
import { DemoClock } from './clock';
import {
  COMPARISON_WORKSPACE_NAME,
  COMPARISON_WORKSPACE_SLUG,
  DEMO_NOW,
  DEMO_SEED_STALE_MS,
  DEMO_SEEDING_ACTION,
  DEMO_WORKSPACE_NAME,
  DEMO_WORKSPACE_SLUG,
  TIMELINE,
} from './constants';
import { seedContext, type Seed } from './context';
import { seedComparisonDemo, seedDemo, type SeedSummary } from './seed';
import { readForeignJobRuns } from './external-reads';
import {
  attachMembers,
  claimDemoWorkspace,
  findDemoWorkspace,
  ownerCtx,
  removeUnfinishedDemo,
  type DemoWorkspaceSpec,
  type DemoWorkspaceState,
} from './workspace';

export {
  COMPARISON,
  COMPARISON_PERIOD,
  COMPARISON_WORKSPACE_NAME,
  DEMO_NOW,
  DEMO_OWNER_EMAIL,
  DEMO_WORKSPACE_NAME,
  DEMO_WORKSPACE_SLUG,
  PILOT,
  PILOT_PERIOD,
} from './constants';
export type { SeedSummary } from './seed';

export interface EnsureDemoOptions {
  /** Wall clock used to judge an unfinished seed (tests). The sample history always uses the demo clock. */
  wallNow?: () => Date;
  /** How often to look again while another process seeds a sample (tests). Default 1 s. */
  pollMs?: number;
  /** Longest real-time wait for another process's seed. Default: until that seed goes stale. */
  maxWaitMs?: number;
}

export interface EnsureDemoResult {
  /** True when this call seeded at least one sample workspace. */
  created: boolean;
  /** The Monday Map sample workspace. */
  workspaceId: string | null;
  /** Every sample workspace (Monday Map first, then the presenter comparison). */
  workspaceIds: string[];
  /** Present when this call seeded the workspace. */
  summary?: SeedSummary;
  durationMs?: number;
}

const inProcess = globalThis as unknown as { __studioDemoSeed?: Promise<EnsureDemoResult> };

interface SampleWorkspace extends DemoWorkspaceSpec {
  /** Clock start of this workspace's history. */
  start: Date;
  /** `verify` runs just before the completion entry is written; it throws to stop the seed. */
  seed(seed: Seed, verify: () => Promise<void>): Promise<SeedSummary | null>;
}

const SAMPLES: SampleWorkspace[] = [
  { name: DEMO_WORKSPACE_NAME, slug: DEMO_WORKSPACE_SLUG, start: TIMELINE.setup, seed: (s, verify) => seedDemo(s, verify) },
  {
    name: COMPARISON_WORKSPACE_NAME,
    slug: COMPARISON_WORKSPACE_SLUG,
    start: TIMELINE.comparisonSetup,
    seed: async (s, verify) => {
      await seedComparisonDemo(s, verify);
      return null;
    },
  },
];

/**
 * Create the demo workspaces if they do not exist yet: "Monday Map (sample)" and the H1
 * "Presenter comparison (sample)". Safe to call on every start, from several processes at
 * once: each workspace's address is claimed with insert-or-find, so exactly one caller seeds it
 * and the others report it as present. A seed that crashed midway (no completion entry, older
 * than 15 minutes) is removed and seeded again. Returns the Monday Map workspace.
 */
export function ensureDemoWorkspace(opts: EnsureDemoOptions = {}): Promise<EnsureDemoResult> {
  // One seed per process at a time; a second caller waits for the first.
  const running = inProcess.__studioDemoSeed;
  if (running) return running;
  const work = run(opts).finally(() => {
    inProcess.__studioDemoSeed = undefined;
  });
  inProcess.__studioDemoSeed = work;
  return work;
}

async function run(opts: EnsureDemoOptions): Promise<EnsureDemoResult> {
  const started = performance.now();
  const result: EnsureDemoResult = { created: false, workspaceId: null, workspaceIds: [] };
  for (const sample of SAMPLES) {
    const outcome = await ensureOne(sample, opts);
    if (outcome.workspaceId) result.workspaceIds.push(outcome.workspaceId);
    if (sample.slug === DEMO_WORKSPACE_SLUG) {
      result.workspaceId = outcome.workspaceId;
      if (outcome.summary) result.summary = outcome.summary;
    }
    result.created ||= outcome.created;
  }
  if (result.created) result.durationMs = Math.round(performance.now() - started);
  return result;
}

async function ensureOne(sample: SampleWorkspace, opts: EnsureDemoOptions): Promise<{ created: boolean; workspaceId: string | null; summary?: SeedSummary }> {
  const wallNow = opts.wallNow ?? (() => new Date());
  let existing = await findDemoWorkspace(sample);
  if (existing && !existing.complete && wallNow().getTime() - existing.workspace.createdAt.getTime() < DEMO_SEED_STALE_MS) {
    // Another process is seeding it. Wait for it to finish, so this process does not start its
    // job worker (boot starts it after this returns) while that seed still has jobs to run.
    existing = await waitForOtherSeed(sample, wallNow, opts.pollMs ?? 1_000, opts.maxWaitMs ?? DEMO_SEED_STALE_MS);
  }
  if (existing) {
    const age = wallNow().getTime() - existing.workspace.createdAt.getTime();
    if (existing.complete || age < DEMO_SEED_STALE_MS) {
      // Accounts registered while the sample was missing become viewers now; registration adds later ones.
      if (existing.complete) await attachMembers(existing.workspace, wallNow());
      return { created: false, workspaceId: existing.workspace.id };
    }
    console.warn(`[demo] removing the unfinished workspace "${sample.name}" and seeding it again.`);
    await removeUnfinishedDemo(existing.workspace.id);
  }

  registerAll();
  // The row's creation time is wall time: it is what tells an unfinished seed from a running one.
  const workspace = await claimDemoWorkspace(sample, wallNow());
  if (!workspace) {
    const other = await findDemoWorkspace(sample);
    return { created: false, workspaceId: other?.workspace.id ?? null };
  }
  try {
    const clock = new DemoClock(sample.start);
    const { ownerId } = await attachMembers(workspace, wallNow());
    const seed = seedContext({ ctx: ownerCtx(workspace, ownerId, clock.now), clock, workspace, ownerId });
    // Before the sample has any job: from here until the completion entry, general job workers
    // pass over this workspace (core claimNext); only the seed's own drain runs its jobs.
    await logActivity(seed.ctx, {
      workflow: 'system',
      action: DEMO_SEEDING_ACTION,
      summary: 'Creating the sample data.',
      detail: { sample: true },
    });
    const summary = await sample.seed(seed, () => assertNoForeignWorker(workspace.id));
    if (clock.now().getTime() > DEMO_NOW.getTime()) throw new Error('The demo clock ran past its end.');
    return { created: true, workspaceId: workspace.id, ...(summary ? { summary } : {}) };
  } catch (error) {
    // A step that failed because another worker took one of its jobs is reported as that.
    const cause = (await foreignWorkerError(workspace.id).catch(() => null)) ?? error;
    // Leave nothing half-made behind: the next start seeds it again from scratch.
    console.error(`[demo] seeding "${sample.name}" failed: ${errorMessage(cause)}`);
    await removeUnfinishedDemo(workspace.id).catch(() => undefined);
    throw cause;
  }
}

/** Poll until the other process's seed completes, disappears or goes stale (or `maxWaitMs` passes). */
async function waitForOtherSeed(sample: SampleWorkspace, wallNow: () => Date, pollMs: number, maxWaitMs: number): Promise<DemoWorkspaceState | null> {
  console.log(`[demo] "${sample.name}" is being created by another process; waiting for it.`);
  const giveUpAt = performance.now() + maxWaitMs;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const state = await findDemoWorkspace(sample);
    if (!state || state.complete || wallNow().getTime() - state.workspace.createdAt.getTime() >= DEMO_SEED_STALE_MS) return state;
    if (performance.now() >= giveUpAt) return state;
  }
}

/**
 * The sample's jobs are dated in its own past (November and December 2026), so any job worker
 * on the real clock sees them as due. When one takes a job during the seed, the job runs on the
 * real clock and the sample's figures (views, publish dates) come out wrong. The seed refuses
 * to finish in that case instead of leaving wrong sample figures behind.
 */
export class DemoSeedInterferenceError extends Error {
  constructor(jobTypes: string[]) {
    super(
      `Another job worker ran ${jobTypes.length} sample job(s) (${[...new Set(jobTypes)].join(', ')}) while the sample was being created. ` +
        'Create the samples before starting a separate worker: run "npm run db:seed" (or let the web process finish its first start) ' +
        'and only then start "npm run worker". The sample is created again at the next start.',
    );
    this.name = 'DemoSeedInterferenceError';
  }
}

async function foreignWorkerError(workspaceId: string): Promise<DemoSeedInterferenceError | null> {
  const runs = await readForeignJobRuns(workspaceId, DEMO_NOW);
  return runs.length > 0 ? new DemoSeedInterferenceError(runs.map((r) => r.type)) : null;
}

async function assertNoForeignWorker(workspaceId: string): Promise<void> {
  const error = await foreignWorkerError(workspaceId);
  if (error) throw error;
}
