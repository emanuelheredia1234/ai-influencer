/**
 * The demo seed is idempotent: boot calls it on every start, from every process.
 */
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { and, eq } from 'drizzle-orm';
import { activityLog, workspaces } from '@/db/schema';
import { listActivity, systemCtx } from '@/server/core';
import { COMPARISON_WORKSPACE_NAME, DEMO_WORKSPACE_NAME, ensureDemoWorkspace } from '@/server/demo';
import { useTestDb as attachTestDb } from '../helpers/db';
import { SEED_TIMEOUT_MS, rowCounts, seedDemoOnce } from './helpers';

attachTestDb({ postgres: true });

describe('demo seed', () => {
  it(
    'creates the two sample workspaces once; running it again creates nothing new',
    async () => {
      const first = await seedDemoOnce();
      expect(first.created).toBe(true);
      expect(first.workspaceIds).toHaveLength(2);
      expect(first.workspaceId).toBe(first.workspaceIds[0]);
      const names = await withSystem((tx) => tx.select({ id: workspaces.id, name: workspaces.name, isDemo: workspaces.isDemo }).from(workspaces));
      expect(names.map((w) => w.name).sort()).toEqual([DEMO_WORKSPACE_NAME, COMPARISON_WORKSPACE_NAME].sort());
      expect(names.every((w) => w.isDemo)).toBe(true);

      const before = await rowCounts();
      const again = await ensureDemoWorkspace();
      expect(again).toMatchObject({ created: false, workspaceId: first.workspaceId, workspaceIds: first.workspaceIds });
      // Two callers at once (two processes booting) still create nothing.
      const [a, b] = await Promise.all([ensureDemoWorkspace(), ensureDemoWorkspace()]);
      expect(a.created || b.created).toBe(false);
      expect(await rowCounts()).toEqual(before);

      // The completion entry is written once per sample workspace, and it says the data is simulated.
      for (const id of first.workspaceIds) {
        const ctx = await systemCtx(id);
        const marks = (await listActivity(ctx, { limit: 500 })).filter((a) => a.action === 'demo.seeded');
        expect(marks).toHaveLength(1);
        expect(marks[0]!.summary).toMatch(/simulated/);
      }
    },
    SEED_TIMEOUT_MS,
  );

  it(
    'a seed that stopped halfway is left to its process for 15 minutes, then removed and seeded again',
    async () => {
      const first = await seedDemoOnce();
      const comparisonId = first.workspaceIds[1]!;
      // Simulate a seed still running in another process: the completion entry is missing.
      const marker = await withSystem((tx) =>
        tx.delete(activityLog).where(and(eq(activityLog.workspaceId, comparisonId), eq(activityLog.action, 'demo.seeded'))).returning(),
      );
      expect(marker).toHaveLength(1);

      // A second process waits for that seed (so it does not start its job worker meanwhile)...
      let settled = false;
      const waiting = ensureDemoWorkspace({ wallNow: () => new Date(Date.now() + 60_000), pollMs: 20 }).finally(() => {
        settled = true;
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(settled).toBe(false);
      // ...and returns once the other process writes the completion entry.
      await withSystem((tx) => tx.insert(activityLog).values(marker.map(({ seq: _seq, ...row }) => row)));
      expect(await waiting).toMatchObject({ created: false, workspaceIds: first.workspaceIds });

      // While the other seed is younger than 15 minutes it is left alone (here: a capped wait).
      await withSystem((tx) => tx.delete(activityLog).where(and(eq(activityLog.workspaceId, comparisonId), eq(activityLog.action, 'demo.seeded'))));
      const soon = await ensureDemoWorkspace({ wallNow: () => new Date(Date.now() + 60_000), pollMs: 20, maxWaitMs: 100 });
      expect(soon).toMatchObject({ created: false, workspaceIds: first.workspaceIds });

      const later = await ensureDemoWorkspace({ wallNow: () => new Date(Date.now() + 20 * 60_000) });
      expect(later.created).toBe(true);
      expect(later.workspaceId).toBe(first.workspaceId);
      expect(later.workspaceIds[1]).not.toBe(comparisonId);
      const remaining = await withSystem((tx) => tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDemo, true)));
      expect(remaining.map((w) => w.id).sort()).toEqual([...later.workspaceIds].sort());
    },
    SEED_TIMEOUT_MS,
  );
});
