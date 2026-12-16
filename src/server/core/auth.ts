import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withSystem, type Tx } from '@/db/client';
import { activityLog, invites, memberships, sessions, users, workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS, type Role } from '@/db/types';
import { hashPassword, hashToken, verifyPassword } from '@/lib/crypto';
import { appUrl, env, isReplitPreview } from '@/lib/env';
import { AppError, ConflictError, ForbiddenError, NotFoundError, UnauthenticatedError, ValidationError } from '@/lib/errors';
import { newId, newSecretToken, randomToken, slugify } from '@/lib/ids';
import { DAY, MINUTE } from '@/lib/time';
import { activityValues, type ActivityInput } from './activity';
import { actorLabel, requireRole, type Ctx, type WorkspaceRow } from './context';

/*
 * Identity: users, sessions, memberships and invites. These records are not owned by one
 * workspace, so everything here runs in the system scope. None of these functions may be
 * called while a `ctx.db` scope is open (the client refuses to nest scopes).
 *
 * Functions that run before anyone is signed in have no context to take the time from; they
 * accept an optional `now` and otherwise read wall time.
 */

export const SESSION_COOKIE = 'studio_session';
export const SESSION_TTL_MS = 30 * DAY;
export const INVITE_TTL_MS = 7 * DAY;
/** A session's expiry is pushed out at most this often, so most requests only read. */
const SESSION_REFRESH_AFTER_MS = DAY;
/** The cookie outlives the session on purpose: the server-side expiry is the one that counts. */
const SESSION_COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  isDemo: boolean;
  createdAt: Date;
  lastLoginAt: Date | null;
}

type UserRow = typeof users.$inferSelect;

function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    isDemo: row.isDemo,
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt,
  };
}

function wallTime(opts: { now?: Date }): Date {
  return opts.now ?? new Date();
}

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address.');
const nameSchema = z.string().trim().min(1, 'Enter a name.').max(80);
const passwordSchema = z.string().min(10, 'Use at least 10 characters for the password.').max(200);
const roleSchema = z.enum(['owner', 'editor', 'viewer']);

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ValidationError(result.error.issues[0]?.message ?? 'Check the form and try again.', {
    fieldErrors: z.flattenError(result.error).fieldErrors,
  });
}

/** Identity changes are written to the workspace's trail in the same system transaction. */
async function recordActivity(
  tx: Tx,
  who: Pick<Ctx, 'workspaceId' | 'actor' | 'now'>,
  input: Omit<ActivityInput, 'workflow'>,
): Promise<void> {
  await tx.insert(activityLog).values(activityValues(who, { workflow: 'security', ...input }));
}

/* ───────────── accounts ───────────── */

async function insertWorkspace(tx: Tx, name: string, now: Date, usesDeploymentKeys: boolean): Promise<WorkspaceRow> {
  const base = slugify(name, 40);
  // The bare slug first, then the slug with a short random tail until one is free.
  for (let attempt = 0; attempt < 6; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${randomToken(4)}`;
    const [row] = await tx
      .insert(workspaces)
      .values({ id: newId('workspace'), name, slug, isDemo: false, usesDeploymentKeys, settings: DEFAULT_WORKSPACE_SETTINGS, createdAt: now })
      .onConflictDoNothing({ target: workspaces.slug })
      .returning();
    if (row) return row;
  }
  throw new ConflictError('Could not find a free address for that workspace name. Try a different name.');
}

/**
 * Create a user and their own workspace. Allowed for the first real account, and afterwards
 * only when ALLOW_SIGNUP=true. The new user owns the new workspace (default settings).
 *
 * They are also added to every demo workspace so the sample data can be explored, but only as
 * a viewer: a demo workspace is shared by every account of the deployment, and accounts that
 * do not know each other must not be able to change it, manage its members or see each other
 * there (see `listMembers` and `assertOwnMembers`).
 */
export async function registerAccount(
  input: { email: string; name: string; password: string; workspaceName: string },
  opts: { now?: Date } = {},
): Promise<{ user: PublicUser; workspace: WorkspaceRow }> {
  const data = parse(
    z.object({ email: emailSchema, name: nameSchema, password: passwordSchema, workspaceName: nameSchema }),
    input,
  );
  const now = wallTime(opts);
  // Hashing is deliberately slow; keep it out of the transaction.
  const passwordHash = await hashPassword(data.password);

  return withSystem(async (tx) => {
    // Serialize registrations, so two people cannot both be "the first account".
    await tx.execute(sql`select pg_advisory_xact_lock(727274002)`);
    const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.isDemo, false)).limit(1);
    if (existing && !env.allowSignup) {
      throw new AppError('signup_closed', 'Sign-up is closed. Ask the workspace owner for an invitation.', 403);
    }

    const [user] = await tx
      .insert(users)
      .values({ id: newId('user'), email: data.email, name: data.name, passwordHash, createdAt: now })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!user) throw new ConflictError('An account with that email already exists. Sign in instead.');

    // Only the deployment's first account gets the operator's environment keys; a workspace
    // created through open sign-up uses only the keys it stores itself.
    const workspace = await insertWorkspace(tx, data.workspaceName, now, !existing);
    await tx.insert(memberships).values({ workspaceId: workspace.id, userId: user.id, role: 'owner', createdAt: now });

    const demos = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDemo, true));
    if (demos.length > 0) {
      await tx
        .insert(memberships)
        .values(demos.map((demo) => ({ workspaceId: demo.id, userId: user.id, role: 'viewer' as const, createdAt: now })))
        .onConflictDoNothing();
    }

    await recordActivity(
      tx,
      { workspaceId: workspace.id, actor: { type: 'user', id: user.id, role: 'owner', name: user.name }, now: () => now },
      {
        action: 'workspace.created',
        subjectType: 'workspace',
        subjectId: workspace.id,
        summary: `Created the workspace "${workspace.name}".`,
      },
    );
    return { user: toPublicUser(user), workspace };
  });
}

/* ───────────── sign-in ───────────── */

const MAX_FAILED_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * MINUTE;
const MAX_TRACKED_KEYS = 10_000;

// Per process and in memory: it slows guessing down, it is not an account lockout.
const attemptsRef = globalThis as unknown as { __studioLoginAttempts?: Map<string, { count: number; resetAt: number }> };
function attempts(): Map<string, { count: number; resetAt: number }> {
  return (attemptsRef.__studioLoginAttempts ??= new Map());
}

/** Forget failed sign-in counts (tests). */
export function resetLoginLimiter(): void {
  attempts().clear();
}

/**
 * Count one try against every key, before the password is checked. Returns false, counting
 * nothing, when a key is already at its limit. Synchronous on purpose: with no `await` between
 * the check and the count, tries that arrive together cannot all pass the check.
 */
function takeAttempt(keys: string[], now: Date): boolean {
  const store = attempts();
  const at = now.getTime();
  const live = keys.map((key) => {
    const entry = store.get(key);
    return entry && entry.resetAt > at ? entry : null;
  });
  if (live.some((entry) => entry !== null && entry.count >= MAX_FAILED_ATTEMPTS)) return false;

  keys.forEach((key, i) => {
    const entry = live[i];
    if (entry) {
      entry.count += 1;
      return;
    }
    // Delete first so the new window goes to the end: the map stays ordered oldest window first.
    store.delete(key);
    // When full, the oldest windows go. Never everything at once: that would let a flood of
    // throwaway keys wipe the counts that matter.
    for (const oldest of store.keys()) {
      if (store.size < MAX_TRACKED_KEYS) break;
      store.delete(oldest);
    }
    store.set(key, { count: 1, resetAt: at + ATTEMPT_WINDOW_MS });
  });
  return true;
}

/** The try that was counted turned out to be a successful sign-in. */
function forgiveAttempt(emailKey: string, otherKeys: string[]): void {
  const store = attempts();
  // The account's own count starts over. A caller address only gets this one try back, so
  // signing in to one account does not buy fresh guesses at others.
  store.delete(emailKey);
  for (const key of otherKeys) {
    const entry = store.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }
}

let decoyHash: Promise<string> | null = null;
/** A real hash to verify against when the email is unknown, so both cases take as long. */
function decoy(): Promise<string> {
  return (decoyHash ??= hashPassword(newSecretToken()));
}

/**
 * Check an email and password. Fails with the same message whether the email is unknown or
 * the password is wrong, and takes about as long either way. At most five tries per 15 minutes
 * are compared against the stored password for one email (or one `clientKey`, e.g. an IP
 * address), whether they arrive one after another or all at once; further tries are refused
 * without being checked.
 */
export async function authenticate(
  email: string,
  password: string,
  opts: { now?: Date; clientKey?: string } = {},
): Promise<PublicUser> {
  const now = wallTime(opts);
  const normalized = String(email ?? '')
    .trim()
    .toLowerCase();
  const emailKey = `email:${normalized}`;
  const clientKeys = opts.clientKey ? [`client:${opts.clientKey}`] : [];
  if (!takeAttempt([emailKey, ...clientKeys], now)) {
    throw new AppError('too_many_attempts', 'Too many sign-in attempts. Wait a few minutes and try again.', 429);
  }

  const [row] = await withSystem((tx) => tx.select().from(users).where(eq(users.email, normalized)).limit(1));
  const candidate = typeof password === 'string' ? password.slice(0, 200) : '';
  const matches = await verifyPassword(candidate, row?.passwordHash ?? (await decoy()));
  if (!row || !matches) throw new UnauthenticatedError('That email and password do not match.');

  forgiveAttempt(emailKey, clientKeys);
  await withSystem((tx) => tx.update(users).set({ lastLoginAt: now }).where(eq(users.id, row.id)));
  return toPublicUser({ ...row, lastLoginAt: now });
}

/* ───────────── sessions ───────────── */

export interface Membership {
  workspace: { id: string; name: string; slug: string; isDemo: boolean };
  role: Role;
}

async function membershipsOf(tx: Tx, userId: string): Promise<(Membership & { row: WorkspaceRow })[]> {
  const rows = await tx
    .select({ workspace: workspaces, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .where(eq(memberships.userId, userId))
    // Real workspaces before demo ones, those the user owns before those they were invited
    // to, then the oldest membership first.
    .orderBy(
      asc(workspaces.isDemo),
      sql`case ${memberships.role} when 'owner' then 0 when 'editor' then 1 else 2 end`,
      asc(memberships.createdAt),
      asc(workspaces.id),
    );
  return rows.map(({ workspace, role }) => ({
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, isDemo: workspace.isDemo },
    role,
    row: workspace,
  }));
}

/** Workspaces a user belongs to: real before demo, owned before invited-to, oldest first. */
export async function listMemberships(userId: string): Promise<Membership[]> {
  const rows = await withSystem((tx) => membershipsOf(tx, userId));
  return rows.map(({ workspace, role }) => ({ workspace, role }));
}

export interface NewSession {
  /** The cookie value. It is not stored; only its hash is. */
  token: string;
  expiresAt: Date;
  activeWorkspaceId: string | null;
}

/**
 * Start a session for a user who has just proven who they are. `workspaceId` selects the
 * active workspace and must be one of theirs; by default it is the first of `listMemberships`.
 */
export async function createSession(
  userId: string,
  opts: { workspaceId?: string; userAgent?: string | null; now?: Date } = {},
): Promise<NewSession> {
  const now = wallTime(opts);
  const token = newSecretToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  return withSystem(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new NotFoundError('User');
    const mine = await membershipsOf(tx, userId);
    if (opts.workspaceId && !mine.some((m) => m.workspace.id === opts.workspaceId)) {
      throw new ForbiddenError('You are not a member of that workspace.');
    }
    const activeWorkspaceId = opts.workspaceId ?? mine[0]?.workspace.id ?? null;
    await tx.insert(sessions).values({
      id: hashToken(token),
      userId,
      activeWorkspaceId,
      userAgent: opts.userAgent?.slice(0, 300) ?? null,
      createdAt: now,
      expiresAt,
    });
    return { token, expiresAt, activeWorkspaceId };
  });
}

export interface SessionInfo {
  user: PublicUser;
  /** Active workspace, or null when the user belongs to none. */
  workspace: WorkspaceRow | null;
  role: Role | null;
  expiresAt: Date;
}

/**
 * Resolve a cookie token to its user and active workspace, or null when the session is
 * unknown or expired. Sliding expiry: a session in use keeps moving 30 days ahead. If the
 * user lost access to the active workspace, the session falls back to another of theirs.
 */
export async function readSession(token: string, opts: { now?: Date } = {}): Promise<SessionInfo | null> {
  if (!token || token.length > 200) return null;
  const now = wallTime(opts);
  const id = hashToken(token);

  return withSystem(async (tx) => {
    const [found] = await tx
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.id, id))
      .limit(1);
    if (!found) return null;
    if (found.session.expiresAt.getTime() <= now.getTime()) {
      await tx.delete(sessions).where(eq(sessions.id, id));
      return null;
    }

    const mine = await membershipsOf(tx, found.user.id);
    const active = mine.find((m) => m.workspace.id === found.session.activeWorkspaceId) ?? mine[0] ?? null;
    const activeId = active?.workspace.id ?? null;

    let expiresAt = found.session.expiresAt;
    const dueForRefresh = expiresAt.getTime() - now.getTime() < SESSION_TTL_MS - SESSION_REFRESH_AFTER_MS;
    if (dueForRefresh || activeId !== found.session.activeWorkspaceId) {
      if (dueForRefresh) expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
      await tx.update(sessions).set({ expiresAt, activeWorkspaceId: activeId }).where(eq(sessions.id, id));
    }
    return { user: toPublicUser(found.user), workspace: active?.row ?? null, role: active?.role ?? null, expiresAt };
  });
}

/** End a session (sign out). Unknown tokens are ignored. */
export async function destroySession(token: string): Promise<void> {
  if (!token) return;
  await withSystem((tx) => tx.delete(sessions).where(eq(sessions.id, hashToken(token))));
}

/**
 * Delete sessions that have expired and invitations nobody answered in time. Nothing depends
 * on this running (both are checked when used); it only keeps the tables small. Meant for the
 * retention sweep.
 */
export async function purgeExpiredIdentityRecords(opts: { now?: Date } = {}): Promise<{ sessions: number; invites: number }> {
  const now = wallTime(opts);
  return withSystem(async (tx) => {
    const gone = await tx.delete(sessions).where(lte(sessions.expiresAt, now)).returning({ id: sessions.id });
    const stale = await tx
      .delete(invites)
      .where(and(isNull(invites.acceptedAt), lte(invites.expiresAt, now)))
      .returning({ id: invites.id });
    return { sessions: gone.length, invites: stale.length };
  });
}

/** Make another of the user's workspaces the active one for this session. */
export async function switchWorkspace(sessionToken: string, workspaceId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = wallTime(opts);
  const id = hashToken(sessionToken);
  await withSystem(async (tx) => {
    const [session] = await tx
      .select({ userId: sessions.userId })
      .from(sessions)
      .where(and(eq(sessions.id, id), gt(sessions.expiresAt, now)))
      .limit(1);
    if (!session) throw new UnauthenticatedError();
    const [membership] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.userId, session.userId), eq(memberships.workspaceId, workspaceId)))
      .limit(1);
    if (!membership) throw new ForbiddenError('You are not a member of that workspace.');
    await tx.update(sessions).set({ activeWorkspaceId: workspaceId }).where(eq(sessions.id, id));
  });
}

/**
 * Write the session cookie. Call from a Server Action or Route Handler. next/headers is
 * imported here, at call time, so plain Node never loads it.
 */
export async function setSessionCookie(token: string): Promise<void> {
  const { cookies } = await import('next/headers');
  // The Replit workspace shows the app in a cross-site frame, where a Lax cookie is never
  // sent. There, and only there, the cookie is SameSite=None (partitioned to that frame).
  const framed = isReplitPreview();
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: framed || appUrl().startsWith('https://'),
    sameSite: framed ? 'none' : 'lax',
    partitioned: framed,
    path: '/',
    maxAge: SESSION_COOKIE_MAX_AGE_S,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const { cookies } = await import('next/headers');
  (await cookies()).delete(SESSION_COOKIE);
}

/* ───────────── members and invites ───────────── */

export interface Member {
  userId: string;
  email: string;
  name: string;
  role: Role;
  joinedAt: Date;
  lastLoginAt: Date | null;
}

/**
 * A demo workspace is shared by every account of the deployment. Nobody manages its members
 * from inside it: only the system (the demo seed) may.
 */
function assertOwnMembers(ctx: Ctx): void {
  if (ctx.workspace.isDemo && ctx.actor.type !== 'system') {
    throw new ForbiddenError('The sample workspace is shared. Its members and invitations cannot be changed.');
  }
}

/**
 * Members of this workspace: owners first, then editors, then viewers; longest-standing first.
 * In a demo workspace a person sees its sample members and themselves, never the other real
 * accounts that were given access to the same sample data.
 */
export async function listMembers(ctx: Ctx): Promise<Member[]> {
  requireRole(ctx, 'viewer');
  const visible =
    ctx.workspace.isDemo && ctx.actor.type !== 'system'
      ? or(eq(users.isDemo, true), ...(ctx.actor.id ? [eq(users.id, ctx.actor.id)] : []))
      : undefined;
  return withSystem((tx) =>
    tx
      .select({
        userId: users.id,
        email: users.email,
        name: users.name,
        role: memberships.role,
        joinedAt: memberships.createdAt,
        lastLoginAt: users.lastLoginAt,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, ctx.workspaceId), visible))
      .orderBy(
        sql`case ${memberships.role} when 'owner' then 0 when 'editor' then 1 else 2 end`,
        asc(memberships.createdAt),
        asc(users.email),
      ),
  );
}

export interface PendingInvite {
  id: string;
  email: string;
  role: Role;
  expiresAt: Date;
  createdAt: Date;
}

/**
 * Invite someone by email. Owner only. Returns the one-time token to put in the invitation
 * link; only its hash is stored. A workspace has one unanswered invitation per email (a unique
 * key): inviting the same email again replaces it in place, so the newest link is the only one
 * that works, however many are created at the same moment.
 */
export async function createInvite(
  ctx: Ctx,
  input: { email: string; role: Role },
): Promise<{ invite: PendingInvite; token: string }> {
  requireRole(ctx, 'owner');
  assertOwnMembers(ctx);
  const data = parse(z.object({ email: emailSchema, role: roleSchema }), input);
  const now = ctx.now();
  const token = newSecretToken();

  return withSystem(async (tx) => {
    const [member] = await tx
      .select({ userId: users.id })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.workspaceId, ctx.workspaceId), eq(users.email, data.email)))
      .limit(1);
    if (member) throw new ConflictError('That person is already a member of this workspace.');

    const fresh = {
      role: data.role,
      tokenHash: hashToken(token),
      createdBy: actorLabel(ctx),
      expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
      createdAt: now,
    };
    const [invite] = await tx
      .insert(invites)
      .values({ id: newId('invite'), workspaceId: ctx.workspaceId, email: data.email, ...fresh })
      .onConflictDoUpdate({
        target: [invites.workspaceId, invites.email],
        targetWhere: sql`accepted_at is null`,
        set: fresh,
      })
      .returning();
    await recordActivity(tx, ctx, {
      action: 'member.invited',
      subjectType: 'invite',
      subjectId: invite!.id,
      summary: `Invited a new ${data.role}.`,
      detail: { role: data.role },
    });
    return {
      invite: {
        id: invite!.id,
        email: invite!.email,
        role: invite!.role,
        expiresAt: invite!.expiresAt,
        createdAt: invite!.createdAt,
      },
      token,
    };
  });
}

/** Invitations that are still waiting for an answer. Owner only. A demo workspace has none. */
export async function listInvites(ctx: Ctx): Promise<PendingInvite[]> {
  requireRole(ctx, 'owner');
  if (ctx.workspace.isDemo && ctx.actor.type !== 'system') return [];
  const now = ctx.now();
  return withSystem((tx) =>
    tx
      .select({
        id: invites.id,
        email: invites.email,
        role: invites.role,
        expiresAt: invites.expiresAt,
        createdAt: invites.createdAt,
      })
      .from(invites)
      .where(and(eq(invites.workspaceId, ctx.workspaceId), isNull(invites.acceptedAt), gt(invites.expiresAt, now)))
      .orderBy(asc(invites.createdAt), asc(invites.id)),
  );
}

/** Withdraw an unanswered invitation. Owner only. Returns false when there was none. */
export async function revokeInvite(ctx: Ctx, inviteId: string): Promise<boolean> {
  requireRole(ctx, 'owner');
  assertOwnMembers(ctx);
  return withSystem(async (tx) => {
    const removed = await tx
      .delete(invites)
      .where(and(eq(invites.id, inviteId), eq(invites.workspaceId, ctx.workspaceId), isNull(invites.acceptedAt)))
      .returning({ id: invites.id, role: invites.role });
    if (!removed[0]) return false;
    await recordActivity(tx, ctx, {
      action: 'member.invite_revoked',
      subjectType: 'invite',
      subjectId: removed[0].id,
      summary: 'Withdrew an invitation.',
    });
    return true;
  });
}

/**
 * What an invitation link leads to, for the accept page. Null when it cannot be used.
 * `hasAccount` tells the page which form to show (sign in, or choose a password). It tells
 * the holder of a valid link nothing `acceptInvite` would not: an existing account can only
 * be enrolled by its own signed-in user.
 */
export async function previewInvite(
  token: string,
  opts: { now?: Date } = {},
): Promise<{ email: string; role: Role; workspaceName: string; hasAccount: boolean } | null> {
  if (!token) return null;
  const now = wallTime(opts);
  return withSystem(async (tx) => {
    const [found] = await tx
      .select({ email: invites.email, role: invites.role, workspaceName: workspaces.name })
      .from(invites)
      .innerJoin(workspaces, eq(workspaces.id, invites.workspaceId))
      .where(and(eq(invites.tokenHash, hashToken(token)), isNull(invites.acceptedAt), gt(invites.expiresAt, now)))
      .limit(1);
    if (!found) return null;
    const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.email, found.email)).limit(1);
    return { ...found, hasAccount: Boolean(account) };
  });
}

/**
 * Accept an invitation. Single use and expiring.
 *
 * - The invited email has no account: one is created with the given name and password.
 * - It has one: holding the link is not enough. `opts.userId` must be that account, i.e. the
 *   caller has signed in as (or has just authenticated) the invited user. Without it the call
 *   fails with UnauthenticatedError, with another account's id with ForbiddenError; either way
 *   the invitation stays unused. The name and password given here are ignored: an invitation
 *   link never changes an existing account, and never enrols one behind its owner's back.
 *
 * `created` tells the caller which happened.
 */
export async function acceptInvite(
  token: string,
  input: { name?: string; password?: string },
  opts: { now?: Date; userId?: string | null } = {},
): Promise<{ user: PublicUser; workspaceId: string; role: Role; created: boolean }> {
  const now = wallTime(opts);
  const tokenHash = hashToken(String(token ?? ''));
  // Hash up front (slow), before the transaction that claims the invitation.
  const passwordHash = input.password ? await hashPassword(parse(passwordSchema, input.password)) : null;

  return withSystem(async (tx) => {
    // Claiming is one conditional statement: of two people using the same link, one wins.
    const [invite] = await tx
      .update(invites)
      .set({ acceptedAt: now })
      .where(and(eq(invites.tokenHash, tokenHash), isNull(invites.acceptedAt), gt(invites.expiresAt, now)))
      .returning();
    if (!invite) {
      const [stale] = await tx.select().from(invites).where(eq(invites.tokenHash, tokenHash)).limit(1);
      if (!stale) throw new AppError('invite_not_found', 'This invitation link is not valid.', 404);
      if (stale.acceptedAt) throw new AppError('invite_used', 'This invitation has already been used.', 409);
      throw new AppError('invite_expired', 'This invitation has expired. Ask for a new one.', 410);
    }

    // Everything thrown from here on rolls the claim back: the invitation can still be used.
    let created = false;
    let [user] = await tx.select().from(users).where(eq(users.email, invite.email)).limit(1);
    if (user) {
      if (!opts.userId) {
        throw new UnauthenticatedError('An account with this email already exists. Sign in to it to accept the invitation.');
      }
      if (opts.userId !== user.id) throw new ForbiddenError('This invitation was sent to a different account.');
    } else {
      if (!passwordHash) throw new ValidationError('Choose a password to create your account.');
      const name = parse(nameSchema, input.name);
      [user] = await tx
        .insert(users)
        .values({ id: newId('user'), email: invite.email, name, passwordHash, createdAt: now })
        .onConflictDoNothing({ target: users.email })
        .returning();
      // Someone registered this email at the same moment. That account was not created here,
      // so it is enrolled like any existing one: by its own signed-in user.
      if (!user) throw new ConflictError('An account with this email was just created. Sign in to it to accept the invitation.');
      created = true;
    }

    // An existing member keeps the role they already have.
    await tx
      .insert(memberships)
      .values({ workspaceId: invite.workspaceId, userId: user.id, role: invite.role, createdAt: now })
      .onConflictDoNothing();
    const [membership] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, invite.workspaceId), eq(memberships.userId, user.id)))
      .limit(1);

    await recordActivity(
      tx,
      {
        workspaceId: invite.workspaceId,
        actor: { type: 'user', id: user.id, role: membership!.role, name: user.name },
        now: () => now,
      },
      {
        action: 'member.joined',
        subjectType: 'user',
        subjectId: user.id,
        summary: `A new ${membership!.role} joined the workspace.`,
        detail: { inviteId: invite.id, role: membership!.role },
      },
    );
    return { user: toPublicUser(user), workspaceId: invite.workspaceId, role: membership!.role, created };
  });
}

/** Lock the workspace row so membership changes of one workspace happen one at a time. */
async function lockMembers(tx: Tx, workspaceId: string): Promise<void> {
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
}

async function ownerCount(tx: Tx, workspaceId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner')));
  return Number(row?.count ?? 0);
}

/** Change a member's role. Owner only. The last owner cannot be demoted. */
export async function changeMemberRole(ctx: Ctx, userId: string, role: Role): Promise<Member> {
  requireRole(ctx, 'owner');
  assertOwnMembers(ctx);
  const next = parse(roleSchema, role);
  const mine = and(eq(memberships.workspaceId, ctx.workspaceId), eq(memberships.userId, userId));

  return withSystem(async (tx) => {
    await lockMembers(tx, ctx.workspaceId);
    const [current] = await tx.select().from(memberships).where(mine).limit(1);
    if (!current) throw new NotFoundError('Member');
    if (current.role !== next) {
      if (current.role === 'owner' && (await ownerCount(tx, ctx.workspaceId)) <= 1) {
        throw new ConflictError('A workspace needs an owner. Make someone else an owner first.');
      }
      await tx.update(memberships).set({ role: next }).where(mine);
      await recordActivity(tx, ctx, {
        action: 'member.role_changed',
        subjectType: 'user',
        subjectId: userId,
        summary: `Changed a member from ${current.role} to ${next}.`,
        detail: { from: current.role, to: next },
      });
    }
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new NotFoundError('Member');
    return { userId, email: user.email, name: user.name, role: next, joinedAt: current.createdAt, lastLoginAt: user.lastLoginAt };
  });
}

/** Remove a member. Owner only. The last owner cannot be removed. */
export async function removeMember(ctx: Ctx, userId: string): Promise<void> {
  requireRole(ctx, 'owner');
  assertOwnMembers(ctx);
  const mine = and(eq(memberships.workspaceId, ctx.workspaceId), eq(memberships.userId, userId));

  await withSystem(async (tx) => {
    await lockMembers(tx, ctx.workspaceId);
    const [current] = await tx.select().from(memberships).where(mine).limit(1);
    if (!current) throw new NotFoundError('Member');
    if (current.role === 'owner' && (await ownerCount(tx, ctx.workspaceId)) <= 1) {
      throw new ConflictError('A workspace needs an owner. Make someone else an owner first.');
    }
    await tx.delete(memberships).where(mine);
    // Their open sessions fall back to another workspace on the next request.
    await tx
      .update(sessions)
      .set({ activeWorkspaceId: null })
      .where(and(eq(sessions.userId, userId), eq(sessions.activeWorkspaceId, ctx.workspaceId)));
    await recordActivity(tx, ctx, {
      action: 'member.removed',
      subjectType: 'user',
      subjectId: userId,
      summary: `Removed a ${current.role} from the workspace.`,
      detail: { role: current.role },
    });
  });
}
