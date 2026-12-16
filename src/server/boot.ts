/**
 * Server startup. Called once per process from `src/instrumentation.ts`, and by the scripts
 * that need a fully wired process (worker, seed).
 *
 * Order matters: handlers and simulators are registered first so the worker never claims a
 * job it cannot run; the database is opened (and migrated) before anything reads it.
 */
import { getEngine } from '@/db/client';
import { markDemoReady } from '@/lib/demo-ready';
import { env } from '@/lib/env';
import { errorMessage } from '@/lib/errors';
import { startWorker } from '@/server/core';
import { ensureDemoWorkspace } from '@/server/demo';
import { registerAll } from '@/server/register';

const state = globalThis as unknown as { __studioBoot?: Promise<BootReport> };

export interface BootReport {
  database: 'ready' | 'unreachable';
  demo: 'created' | 'present' | 'skipped' | 'failed';
  worker: 'started' | 'already_running' | 'disabled';
}

export interface BootOptions {
  /** Start the in-process job worker. Default: `RUN_WORKER` (true). */
  worker?: boolean;
  /** Seed the demo workspace. Default: `SEED_DEMO` (true). */
  demo?: boolean;
}

export function boot(opts: BootOptions = {}): Promise<BootReport> {
  state.__studioBoot ??= run(opts);
  return state.__studioBoot;
}

async function run(opts: BootOptions): Promise<BootReport> {
  const report: BootReport = { database: 'unreachable', demo: 'skipped', worker: 'disabled' };
  registerAll();

  try {
    const engine = await getEngine();
    report.database = 'ready';
    console.log(`[boot] database ready: ${engine.kind} at ${engine.location}, row-level security ${engine.rlsMode}`);
  } catch (error) {
    // Keep serving: /api/health reports the problem and the next request retries the connection.
    console.error(`[boot] database is not reachable: ${errorMessage(error)}`);
    state.__studioBoot = undefined;
    return report;
  }

  // The worker starts before the sample is seeded. Seeding can take many minutes against a
  // remote database, and real workspaces' jobs must not wait for it. An unscoped worker skips
  // the jobs of a sample that is still being seeded (core jobs, claimNext), so the two do not
  // interfere.
  if (opts.worker ?? env.runWorker) {
    report.worker = startWorker() ? 'started' : 'already_running';
    console.log(`[boot] worker ${report.worker}`);
  }

  if (opts.demo ?? env.seedDemo) {
    try {
      const demo = await ensureDemoWorkspace();
      report.demo = demo.created ? 'created' : 'present';
      // From now on the landing page may link the samples' public pages.
      markDemoReady();
      console.log(`[boot] demo workspace ${report.demo}`);
    } catch (error) {
      report.demo = 'failed';
      console.error(`[boot] demo workspace could not be prepared: ${errorMessage(error)}`);
    }
  }
  return report;
}
