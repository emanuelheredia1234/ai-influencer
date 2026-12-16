import { withSystem } from '@/db/client';
import { memberships, users, workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS, type Role, type WorkspaceSettings } from '@/db/types';
import { newId, randomToken, slugify } from '@/lib/ids';
import { buildCtx, type Ctx, type WorkspaceRow } from '@/server/core/context';

export interface TestClock {
  now: () => Date;
  /** Move the clock forward. */
  advance: (ms: number) => void;
  set: (iso: string) => void;
}

/** A clock that only moves when the test moves it. */
export function fixedClock(startIso = '2026-12-01T17:00:00.000Z'): TestClock {
  let current = new Date(startIso).getTime();
  if (Number.isNaN(current)) throw new Error(`fixedClock: "${startIso}" is not a date.`);
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
    set: (iso) => {
      current = new Date(iso).getTime();
    },
  };
}

export interface TestUser {
  id: string;
  email: string;
  name: string;
}

export interface TestWorkspace {
  /** Owner context for the new workspace. */
  ctx: Ctx;
  workspace: WorkspaceRow;
  user: TestUser;
}

async function insertUser(name: string): Promise<TestUser> {
  const user = { id: newId('user'), email: `${slugify(name)}-${randomToken(6)}@example.test`, name };
  // Not a usable password hash on purpose: these users never sign in, and hashing is slow.
  await withSystem((tx) => tx.insert(users).values({ ...user, passwordHash: 'not-a-hash' }));
  return user;
}

/** A workspace with one owner, and that owner's context. */
export async function createTestWorkspace(
  opts: { name?: string; isDemo?: boolean; settings?: Partial<WorkspaceSettings>; now?: () => Date } = {},
): Promise<TestWorkspace> {
  const name = opts.name ?? 'Test workspace';
  const user = await insertUser(`${name} owner`);
  const workspace = await withSystem(async (tx) => {
    const [row] = await tx
      .insert(workspaces)
      .values({
        id: newId('workspace'),
        name,
        slug: `${slugify(name, 30)}-${randomToken(6)}`,
        isDemo: opts.isDemo ?? false,
        // Test workspaces stand in for the deployment's own workspace (environment keys apply).
        usesDeploymentKeys: !opts.isDemo,
        settings: { ...DEFAULT_WORKSPACE_SETTINGS, ...opts.settings },
      })
      .returning();
    await tx.insert(memberships).values({ workspaceId: row!.id, userId: user.id, role: 'owner' });
    return row!;
  });
  const ctx = buildCtx(workspace, { type: 'user', id: user.id, role: 'owner', name: user.name }, { now: opts.now });
  return { ctx, workspace, user };
}

/** The same person and workspace with a different role (not written to the database). */
export function asRole(ctx: Ctx, role: Role): Ctx {
  return { ...ctx, actor: { ...ctx.actor, type: 'user', role } };
}

/** The same workspace and clock, acting as the system (jobs, webhooks). */
export function asSystem(ctx: Ctx): Ctx {
  return { ...ctx, actor: { type: 'system', id: null, role: null, name: 'Studio' } };
}

/** The same workspace and clock, acting as an anonymous visitor. */
export function asPublic(ctx: Ctx): Ctx {
  return { ...ctx, actor: { type: 'public', id: null, role: null, name: 'Visitor' } };
}

/** A second real member of the workspace, with their own context. */
export async function createTestMember(ctx: Ctx, role: Role, name = `Test ${role}`): Promise<{ ctx: Ctx; user: TestUser }> {
  const user = await insertUser(name);
  await withSystem((tx) => tx.insert(memberships).values({ workspaceId: ctx.workspaceId, userId: user.id, role }));
  return { ctx: { ...ctx, actor: { type: 'user', id: user.id, role, name: user.name } }, user };
}
