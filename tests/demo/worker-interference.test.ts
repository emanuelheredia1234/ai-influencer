/**
 * A general job worker passes over the jobs of an unfinished sample (see
 * review-concurrent-worker). A run scoped to the sample workspace on the real clock still
 * claims them: its jobs are all dated in the past, so it would run them on today's clock. The
 * seed must not leave a sample with wrong figures behind: it stops with an error that says what
 * happened and what to do, and removes the unfinished sample so the next start seeds it again.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { workspaces } from '@/db/schema';
import { runPendingJobs } from '@/server/core';
import { DemoSeedInterferenceError, ensureDemoWorkspace } from '@/server/demo';
import { useTestDb as attachTestDb } from '../helpers/db';
import { SEED_TIMEOUT_MS } from './helpers';

attachTestDb({ postgres: true });

describe('seed with a wall-clock worker scoped to the sample running', () => {
  it(
    'refuses to finish, says why, and leaves no sample behind',
    async () => {
      let done = false;
      let ran = 0;
      const worker = (async () => {
        while (!done) {
          try {
            const samples = await withSystem((tx) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDemo, true)));
            for (const sample of samples) ran += await runPendingJobs({ max: 20, workspaceId: sample.id });
          } catch {
            /* keep polling, as a worker does */
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      })();
      let failure: unknown = null;
      try {
        await ensureDemoWorkspace();
      } catch (error) {
        failure = error;
      } finally {
        done = true;
        await worker;
      }
      expect(ran).toBeGreaterThan(0);
      expect(failure).toBeInstanceOf(DemoSeedInterferenceError);
      expect(String((failure as Error).message)).toMatch(/npm run db:seed/);
      const left = await withSystem((tx) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDemo, true)));
      expect(left).toEqual([]);
    },
    SEED_TIMEOUT_MS,
  );
});
