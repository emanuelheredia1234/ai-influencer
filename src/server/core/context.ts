import { eq } from 'drizzle-orm';
import { currentScope, withSystem, withWorkspace, type Tx } from '@/db/client';
import { workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS, type ActorType, type Role, type WorkspaceSettings } from '@/db/types';
import { ForbiddenError, NotFoundError } from '@/lib/errors';

export type WorkspaceRow = typeof workspaces.$inferSelect;

export interface CtxWorkspace {
  id: string;
  name: string;
  slug: string;
  isDemo: boolean;
  /** May fall back to the deployment's environment keys (system-set; see providers/credentials.ts). */
  usesDeploymentKeys: boolean;
  settings: WorkspaceSettings;
  /** Snapshot taken when the context was built. Long-running work re-reads it (see policy.ts). */
  pausedAt: Date | null;
}

export interface CtxActor {
  type: ActorType;
  id: string | null;
  role: Role | null;
  name: string;
}

/** Who is acting, in which workspace, at what time. Every domain function takes one first. */
export interface Ctx {
  workspaceId: string;
  workspace: CtxWorkspace;
  actor: CtxActor;
  /** Clock. Tests and the demo seed inject one; domain code never calls `new Date()`. */
  now(): Date;
  /** Workspace-scoped transaction. Re-entrant: inside an open one it reuses that transaction. */
  db<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface CtxOptions {
  now?: () => Date;
}

/**
 * Stored settings merged over the defaults, so a workspace created before a setting existed
 * still gets a value for it.
 */
export function resolveWorkspaceSettings(stored: Partial<WorkspaceSettings> | null | undefined): WorkspaceSettings {
  const raw = stored ?? {};
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    ...raw,
    retention: { ...DEFAULT_WORKSPACE_SETTINGS.retention, ...raw.retention },
    disclosure: { ...DEFAULT_WORKSPACE_SETTINGS.disclosure, ...raw.disclosure },
    allowedImportHosts: raw.allowedImportHosts ?? DEFAULT_WORKSPACE_SETTINGS.allowedImportHosts,
  };
}

function wallClock(): Date {
  // The one place a context gets real time from; everything downstream calls ctx.now().
  return new Date();
}

export function buildCtx(workspace: WorkspaceRow, actor: CtxActor, opts: CtxOptions = {}): Ctx {
  const workspaceId = workspace.id;
  return {
    workspaceId,
    workspace: {
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      isDemo: workspace.isDemo,
      usesDeploymentKeys: workspace.usesDeploymentKeys ?? false,
      settings: resolveWorkspaceSettings(workspace.settings),
      pausedAt: workspace.pausedAt,
    },
    actor: { ...actor },
    now: opts.now ?? wallClock,
    db: (fn) => withWorkspace(workspaceId, fn),
  };
}

async function loadWorkspace(workspaceId: string): Promise<WorkspaceRow> {
  const query = (tx: Tx) => tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  // A workspace may read its own row, so this also works inside that workspace's open scope.
  // Inside a system scope the lookup joins it instead of nesting.
  const rows = currentScope()?.kind === 'system' ? await withSystem(query) : await withWorkspace(workspaceId, query);
  const row = rows[0];
  if (!row) throw new NotFoundError('Workspace');
  return row;
}

export interface SystemCtxOptions extends CtxOptions {
  /** Who is accountable, e.g. the user that queued the job. */
  actorId?: string | null;
  actorName?: string;
  /** `ai` marks model-proposed work; `webhook` marks provider events. Default `system`. */
  actorType?: 'system' | 'ai' | 'webhook';
}

/** Context for jobs and webhooks. Resolve the workspace in `withSystem` first, then call this. */
export async function systemCtx(workspaceId: string, opts: SystemCtxOptions = {}): Promise<Ctx> {
  const workspace = await loadWorkspace(workspaceId);
  const type = opts.actorType ?? 'system';
  const name = opts.actorName ?? (type === 'ai' ? 'Studio AI' : type === 'webhook' ? 'Provider event' : 'Studio');
  return buildCtx(workspace, { type, id: opts.actorId ?? null, role: null, name }, opts);
}

/** Context for anonymous public routes. It can never pass a role check. */
export async function publicCtx(workspaceId: string, opts: CtxOptions = {}): Promise<Ctx> {
  const workspace = await loadWorkspace(workspaceId);
  return buildCtx(workspace, { type: 'public', id: null, role: null, name: 'Visitor' }, opts);
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/**
 * owner > editor > viewer. System actors pass every check. AI actors may draft (editor) but
 * never decide (owner): model output is a proposal a person accepts. Webhook and public actors
 * never pass.
 */
export function hasRole(ctx: Ctx, minimumRole: Role): boolean {
  switch (ctx.actor.type) {
    case 'system':
      return true;
    case 'ai':
      return minimumRole !== 'owner';
    case 'user':
      return ctx.actor.role !== null && ROLE_RANK[ctx.actor.role] >= ROLE_RANK[minimumRole];
    default:
      return false;
  }
}

export function requireRole(ctx: Ctx, minimumRole: Role): void {
  if (hasRole(ctx, minimumRole)) return;
  throw new ForbiddenError(
    minimumRole === 'owner'
      ? 'Only the workspace owner can do that.'
      : minimumRole === 'editor'
        ? 'Your role is read-only in this workspace.'
        : 'You do not have access to this workspace.',
  );
}

/**
 * Gate for core functions that change state. Passes people who can edit, the studio's own
 * work (system, AI) and verified provider events; refuses read-only members and anonymous
 * visitors. Domain functions still make their own, stricter checks: this is the floor under
 * them, so a forgotten check cannot let a visitor move money or lift a stop.
 */
export function assertCanWrite(ctx: Ctx): void {
  if (ctx.actor.type === 'webhook' || hasRole(ctx, 'editor')) return;
  throw new ForbiddenError(
    ctx.actor.type === 'public' ? 'Anonymous visitors cannot change this workspace.' : 'Your role is read-only in this workspace.',
  );
}

/** Value for `createdBy`-style columns: the user id, or the actor type ("system", "ai", …). */
export function actorLabel(ctx: Ctx): string {
  return ctx.actor.id ?? ctx.actor.type;
}

/**
 * The signed-in user and their active workspace, or null. Reads the session cookie through
 * next/headers, imported lazily so plain Node (tests, scripts, the worker) never loads Next.
 */
export async function getOptionalCtx(): Promise<Ctx | null> {
  const { cookies } = await import('next/headers');
  const { SESSION_COOKIE, readSession } = await import('./auth');
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const session = await readSession(token);
  if (!session || !session.workspace || !session.role) return null;
  return buildCtx(session.workspace, {
    type: 'user',
    id: session.user.id,
    role: session.role,
    name: session.user.name,
  });
}

/** Like `getOptionalCtx`, but redirects to /login when there is no valid session. */
export async function getCtx(): Promise<Ctx> {
  const ctx = await getOptionalCtx();
  if (ctx) return ctx;
  const { redirect } = await import('next/navigation');
  return redirect('/login');
}
