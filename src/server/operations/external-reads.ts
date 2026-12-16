/**
 * Read-only queries on tables operations does not own, kept in one place so the coupling is
 * visible. Nothing here writes. Replace each with the owner's export once one exists.
 *
 * - `workspaces` (core): ids of every workspace, for the system retention sweep. Core exports
 *   no workspace listing.
 * - `jobs` (core): whether a system `retention.sweep` is already queued. Core's `listJobs` only
 *   lists one workspace's jobs, and the sweep is a system job.
 * - `connected_accounts` (core / providers): social and feed accounts by id, label and status,
 *   for the automation-scope form. The secret column is never selected. Distribution's
 *   `listAccounts` covers social accounts only; order feeds have no listing export.
 */
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { connectedAccounts, jobs, workspaces } from '@/db/schema';
import type { Ctx } from '@/server/core';

/** Every workspace id. System scope: call only from the retention sweep, outside any scope. */
export async function readAllWorkspaceIds(): Promise<string[]> {
  const rows = await withSystem((tx) => tx.select({ id: workspaces.id }).from(workspaces).orderBy(asc(workspaces.createdAt), asc(workspaces.id)));
  return rows.map((r) => r.id);
}

export interface AccountOption {
  id: string;
  provider: string;
  kind: string;
  label: string;
  platform: string | null;
  handle: string | null;
  status: string;
}

/** Accounts an automation scope can name: social accounts and feeds (never API keys, never secrets). */
export async function readNamedAccounts(ctx: Ctx): Promise<AccountOption[]> {
  return ctx.db((tx) =>
    tx
      .select({
        id: connectedAccounts.id,
        provider: connectedAccounts.provider,
        kind: connectedAccounts.kind,
        label: connectedAccounts.label,
        platform: connectedAccounts.platform,
        handle: connectedAccounts.handle,
        status: connectedAccounts.status,
      })
      .from(connectedAccounts)
      .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), inArray(connectedAccounts.kind, ['social_account', 'feed'])))
      .orderBy(asc(connectedAccounts.label), asc(connectedAccounts.id)),
  );
}

/** True when a system retention sweep is queued or running. Call outside any database scope. */
export async function readSweepQueued(): Promise<boolean> {
  const rows = await withSystem((tx) =>
    tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.type, 'retention.sweep'), isNull(jobs.workspaceId), inArray(jobs.status, ['queued', 'running'])))
      .limit(1),
  );
  return rows.length > 0;
}
