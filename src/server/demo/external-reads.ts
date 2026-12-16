/**
 * Read-only lookups of other domains' tables that the demo seed needs and that the owning
 * domains do not export yet. Every query is a SELECT filtered by the demo workspace's id. Nothing here writes (writes the seed cannot avoid are in
 * `historical-writes.ts`, each with its reason).
 */
import { and, eq, gt, or } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { assets, jobs } from '@/db/schema';
import type { Ctx } from '@/server/core';

/** evidence: the private asset holding the uploaded file of a source version. */
export async function readSourceFileAsset(ctx: Ctx, sourceVersionId: string): Promise<string | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.workspaceId, ctx.workspaceId), eq(assets.sourceVersionId, sourceVersionId), eq(assets.kind, 'source_file')))
      .limit(1),
  );
  return row?.id ?? null;
}

/**
 * core (job queue): jobs of a sample workspace that a worker on the real clock started while
 * the sample was being seeded. The seed runs every job of its workspace on the demo clock,
 * which stops at DEMO_NOW, so a job started later than that, or one still running after the
 * seed's last drain, was taken by another worker (`npm run worker`, or the worker of a second
 * web process). Read in the system scope: the check runs after a failure too.
 */
export async function readForeignJobRuns(workspaceId: string, demoNow: Date): Promise<{ id: string; type: string }[]> {
  return withSystem((tx) =>
    tx
      .select({ id: jobs.id, type: jobs.type })
      .from(jobs)
      .where(and(eq(jobs.workspaceId, workspaceId), or(gt(jobs.startedAt, demoNow), gt(jobs.finishedAt, demoNow), eq(jobs.status, 'running'))))
      .limit(20),
  );
}
