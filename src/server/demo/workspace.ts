/**
 * The demo workspace row, its sample owner and the viewer memberships of real accounts.
 *
 * There is no core function that creates a demo workspace (registration only ever creates
 * normal ones), so this module writes the identity rows itself, in the system scope, exactly
 * as registration does: one workspace, one owner membership, viewers for every real account.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { withSystem, type Tx } from '@/db/client';
import { activityLog, memberships, users, workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS } from '@/db/types';
import { newId, newSecretToken } from '@/lib/ids';
import { buildCtx, type Ctx, type WorkspaceRow } from '@/server/core';
import { DEMO_OWNER_EMAIL, DEMO_OWNER_NAME, DEMO_SEEDED_ACTION } from './constants';

export interface DemoWorkspaceSpec {
  name: string;
  slug: string;
}

export interface DemoWorkspaceState {
  workspace: WorkspaceRow;
  /** The seed finished (its completion entry is in the activity log). */
  complete: boolean;
}

/** A sample workspace, if it exists (only the seed creates demo workspaces). */
export async function findDemoWorkspace(spec: DemoWorkspaceSpec): Promise<DemoWorkspaceState | null> {
  return withSystem(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.isDemo, true), eq(workspaces.name, spec.name)))
      .orderBy(asc(workspaces.createdAt))
      .limit(1);
    if (!workspace) return null;
    const [marker] = await tx
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(and(eq(activityLog.workspaceId, workspace.id), eq(activityLog.action, DEMO_SEEDED_ACTION)))
      .limit(1);
    return { workspace, complete: Boolean(marker) };
  });
}

/**
 * Claim the sample workspace's address. Returns the new row, or null when another process (or
 * an earlier start) already created that sample workspace: insert-or-find on the unique slug,
 * never check-then-insert. Only when a real workspace happens to use the address does the
 * sample take a numbered one.
 */
export async function claimDemoWorkspace(spec: DemoWorkspaceSpec, now: Date): Promise<WorkspaceRow | null> {
  return withSystem(async (tx) => {
    for (let n = 1; n <= 5; n++) {
      const slug = n === 1 ? spec.slug : `${spec.slug}-${n}`;
      const [row] = await tx
        .insert(workspaces)
        .values({ id: newId('workspace'), name: spec.name, slug, isDemo: true, settings: DEFAULT_WORKSPACE_SETTINGS, createdAt: now })
        .onConflictDoNothing({ target: workspaces.slug })
        .returning();
      if (row) return row;
      const [holder] = await tx.select({ isDemo: workspaces.isDemo }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
      if (holder?.isDemo) return null;
    }
    return null;
  });
}

/** Remove a demo workspace whose seed never finished (every row cascades with it). */
export async function removeUnfinishedDemo(workspaceId: string): Promise<void> {
  await withSystem(async (tx) => {
    await tx.delete(workspaces).where(and(eq(workspaces.id, workspaceId), eq(workspaces.isDemo, true)));
  });
}

/**
 * The sample owner: a demo user with no usable password (it can never sign in), owner of the
 * demo workspace so the seed's decisions have an accountable owner in the activity trail.
 * Real accounts that already exist become viewers, as registration does for later accounts.
 */
export async function attachMembers(workspace: WorkspaceRow, now: Date): Promise<{ ownerId: string; viewers: number }> {
  return withSystem(async (tx) => {
    // One sample owner per deployment, even when two sample workspaces are seeded at once.
    await tx.execute(sql`select pg_advisory_xact_lock(727274011)`);
    const ownerId = await sampleOwnerId(tx, now);
    await tx.insert(memberships).values({ workspaceId: workspace.id, userId: ownerId, role: 'owner', createdAt: now }).onConflictDoNothing();
    const real = await tx.select({ id: users.id }).from(users).where(eq(users.isDemo, false));
    if (real.length > 0) {
      await tx
        .insert(memberships)
        .values(real.map((u) => ({ workspaceId: workspace.id, userId: u.id, role: 'viewer' as const, createdAt: now })))
        .onConflictDoNothing();
    }
    return { ownerId, viewers: real.length };
  });
}

/**
 * The demo user that owns the samples. It is found by its demo flag, never by email alone: a
 * real account may have registered with the sample owner's address before the seed ran, and
 * that account must stay a viewer like every other. When the address is taken, the sample
 * owner gets a generated one in the same reserved domain.
 */
async function sampleOwnerId(tx: Tx, now: Date): Promise<string> {
  const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.isDemo, true)).orderBy(asc(users.createdAt)).limit(1);
  if (existing) return existing.id;
  for (const email of [DEMO_OWNER_EMAIL, `sample-owner-${newSecretToken().slice(0, 12).toLowerCase()}@demo.invalid`]) {
    const [inserted] = await tx
      .insert(users)
      .values({
        id: newId('user'),
        email,
        name: DEMO_OWNER_NAME,
        // Not a password hash: verification of anything against it fails.
        passwordHash: `demo-no-login:${newSecretToken()}`,
        isDemo: true,
        createdAt: now,
      })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });
    if (inserted) return inserted.id;
  }
  throw new Error('Demo seed: could not create the sample owner.');
}

/** The sample owner's context on the demo clock. */
export function ownerCtx(workspace: WorkspaceRow, ownerId: string, now: () => Date): Ctx {
  return buildCtx(workspace, { type: 'user', id: ownerId, role: 'owner', name: DEMO_OWNER_NAME }, { now });
}
