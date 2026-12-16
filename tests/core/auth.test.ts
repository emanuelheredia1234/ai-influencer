import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { invites, memberships, sessions, users } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS } from '@/db/types';
import { hashToken } from '@/lib/crypto';
import { ConflictError, ForbiddenError, NotFoundError, UnauthenticatedError, ValidationError } from '@/lib/errors';
import { DAY, MINUTE } from '@/lib/time';
import { listActivity } from '@/server/core/activity';
import {
  INVITE_TTL_MS,
  SESSION_TTL_MS,
  acceptInvite,
  authenticate,
  changeMemberRole,
  createInvite,
  createSession,
  destroySession,
  listInvites,
  listMembers,
  listMemberships,
  previewInvite,
  purgeExpiredIdentityRecords,
  readSession,
  registerAccount,
  removeMember,
  resetLoginLimiter,
  revokeInvite,
  switchWorkspace,
} from '@/server/core/auth';
import { buildCtx, type Ctx } from '@/server/core/context';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asRole, createTestMember, createTestWorkspace, fixedClock } from '../helpers/factories';

const PASSWORD = 'correct horse battery';
const T0 = new Date('2026-12-10T18:00:00.000Z');

function ownerCtx(account: Awaited<ReturnType<typeof registerAccount>>, now: () => Date = () => T0): Ctx {
  return buildCtx(account.workspace, { type: 'user', id: account.user.id, role: 'owner', name: account.user.name }, { now });
}

let counter = 0;
function freshEmail(): string {
  counter += 1;
  return `person${counter}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

/** An account in its own workspace; needs ALLOW_SIGNUP once the first account exists. */
async function signUp(name = 'Ada Owner', workspaceName = 'Ada Studio') {
  const email = freshEmail();
  const account = await registerAccount({ email, name, password: PASSWORD, workspaceName }, { now: T0 });
  return { ...account, email };
}

function suite(label: string, postgres: boolean) {
  describe(`accounts and sessions (${label})`, () => {
    useTestDb({ postgres });
    beforeEach(() => {
      resetLoginLimiter();
      process.env.ALLOW_SIGNUP = 'true';
    });
    afterEach(() => {
      delete process.env.ALLOW_SIGNUP;
    });

    // This test must stay first: it needs a database without any account.
    it('lets the first account in, then closes sign-up unless ALLOW_SIGNUP=true', async () => {
      delete process.env.ALLOW_SIGNUP;
      // A demo workspace with its demo user exists before anyone has signed up.
      const demo = await createTestWorkspace({ name: 'Monday Map demo', isDemo: true });
      await withSystem((tx) => tx.update(users).set({ isDemo: true }).where(eq(users.id, demo.user.id)));

      const first = await registerAccount(
        { email: '  Owner@Example.TEST ', name: ' Ada Owner ', password: PASSWORD, workspaceName: 'Monday Map Studio' },
        { now: T0 },
      );
      expect(first.user).toMatchObject({ email: 'owner@example.test', name: 'Ada Owner', isDemo: false, lastLoginAt: null });
      expect(first.user).not.toHaveProperty('passwordHash');
      expect(first.workspace).toMatchObject({
        name: 'Monday Map Studio',
        slug: 'monday-map-studio',
        isDemo: false,
        pausedAt: null,
      });
      expect(first.workspace.settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);

      // Owner of the new workspace. In the demo workspace, which every account shares, only a
      // viewer: enough to explore the sample data.
      const mine = await listMemberships(first.user.id);
      expect(mine).toEqual([
        {
          workspace: { id: first.workspace.id, name: 'Monday Map Studio', slug: 'monday-map-studio', isDemo: false },
          role: 'owner',
        },
        { workspace: { id: demo.workspace.id, name: 'Monday Map demo', slug: demo.workspace.slug, isDemo: true }, role: 'viewer' },
      ]);
      const [stored] = await withSystem((tx) => tx.select().from(users).where(eq(users.id, first.user.id)));
      expect(stored!.passwordHash.startsWith('scrypt$')).toBe(true);
      expect(stored!.passwordHash).not.toContain(PASSWORD);
      expect((await listActivity(ownerCtx(first))).map((a) => a.action)).toEqual(['workspace.created']);

      // Closed now.
      await expect(
        registerAccount({ email: 'second@example.test', name: 'Second', password: PASSWORD, workspaceName: 'Second Studio' }),
      ).rejects.toMatchObject({ code: 'signup_closed', status: 403 });
      process.env.ALLOW_SIGNUP = 'false';
      await expect(
        registerAccount({ email: 'second@example.test', name: 'Second', password: PASSWORD, workspaceName: 'Second Studio' }),
      ).rejects.toMatchObject({ code: 'signup_closed' });

      // Open again when the operator says so.
      process.env.ALLOW_SIGNUP = 'true';
      const second = await registerAccount({
        email: 'second@example.test',
        name: 'Second',
        password: PASSWORD,
        workspaceName: 'Monday Map Studio',
      });
      // Same workspace name, different address.
      expect(second.workspace.slug).toMatch(/^monday-map-studio-[a-z2-7]{4}$/);
      expect((await listMemberships(second.user.id)).map((m) => m.workspace.isDemo)).toEqual([false, true]);
      // One account per email.
      await expect(
        registerAccount({ email: 'SECOND@example.test', name: 'Again', password: PASSWORD, workspaceName: 'Third' }),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it('validates what a new account needs', async () => {
      const ok = { email: freshEmail(), name: 'Ada', password: PASSWORD, workspaceName: 'Studio' };
      await expect(registerAccount({ ...ok, email: 'not-an-email' })).rejects.toBeInstanceOf(ValidationError);
      await expect(registerAccount({ ...ok, name: '   ' })).rejects.toBeInstanceOf(ValidationError);
      await expect(registerAccount({ ...ok, password: 'short' })).rejects.toMatchObject({
        message: 'Use at least 10 characters for the password.',
      });
      await expect(registerAccount({ ...ok, workspaceName: '' })).rejects.toBeInstanceOf(ValidationError);
      const [none] = await withSystem((tx) => tx.select().from(users).where(eq(users.email, ok.email)));
      expect(none).toBeUndefined();
    });

    it('signs in with the right password and gives the same answer for every wrong one', async () => {
      const account = await signUp();
      const user = await authenticate(` ${account.email.toUpperCase()} `, PASSWORD, { now: T0 });
      expect(user).toMatchObject({ id: account.user.id, email: account.email });
      expect(user.lastLoginAt?.toISOString()).toBe(T0.toISOString());

      const wrongPassword = await authenticate(account.email, 'wrong password!', { now: T0 }).catch((e) => e);
      const unknownEmail = await authenticate('nobody@example.test', PASSWORD, { now: T0 }).catch((e) => e);
      expect(wrongPassword).toBeInstanceOf(UnauthenticatedError);
      expect(unknownEmail).toBeInstanceOf(UnauthenticatedError);
      expect(wrongPassword.message).toBe(unknownEmail.message);
      expect(wrongPassword.code).toBe(unknownEmail.code);
      await expect(authenticate(account.email, '', { now: T0 })).rejects.toBeInstanceOf(UnauthenticatedError);
    });

    it('slows down repeated wrong passwords', async () => {
      const account = await signUp();
      for (let i = 0; i < 5; i++) {
        await expect(authenticate(account.email, `guess number ${i}`, { now: T0 })).rejects.toBeInstanceOf(UnauthenticatedError);
      }
      // Even the right password has to wait now.
      await expect(authenticate(account.email, PASSWORD, { now: T0 })).rejects.toMatchObject({
        code: 'too_many_attempts',
        status: 429,
      });
      // Another account is not affected.
      const other = await signUp('Bea', 'Bea Studio');
      expect((await authenticate(other.email, PASSWORD, { now: T0 })).id).toBe(other.user.id);

      const later = new Date(T0.getTime() + 15 * MINUTE);
      expect((await authenticate(account.email, PASSWORD, { now: later })).id).toBe(account.user.id);

      // A success clears the count: four misses, a hit, four more misses are all answered.
      for (let round = 0; round < 2; round++) {
        for (let i = 0; i < 4; i++) {
          await expect(authenticate(account.email, 'still guessing', { now: later })).rejects.toBeInstanceOf(
            UnauthenticatedError,
          );
        }
        expect((await authenticate(account.email, PASSWORD, { now: later })).id).toBe(account.user.id);
      }
      // The same client trying many emails is limited too.
      for (let i = 0; i < 5; i++) {
        await expect(
          authenticate(`victim${i}@example.test`, 'guess guess guess', { now: T0, clientKey: '203.0.113.9' }),
        ).rejects.toBeInstanceOf(UnauthenticatedError);
      }
      await expect(authenticate(other.email, PASSWORD, { now: T0, clientKey: '203.0.113.9' })).rejects.toMatchObject({
        code: 'too_many_attempts',
      });
    });

    it('runs a session through its whole life', async () => {
      const account = await signUp();
      const session = await createSession(account.user.id, { userAgent: 'Mobile Safari', now: T0 });
      expect(session.token).toMatch(/^[a-z2-7]{32}$/);
      expect(session.activeWorkspaceId).toBe(account.workspace.id);
      expect(session.expiresAt.getTime() - T0.getTime()).toBe(SESSION_TTL_MS);

      // Only the hash of the token is stored.
      const rows = await withSystem((tx) => tx.select().from(sessions).where(eq(sessions.userId, account.user.id)));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: hashToken(session.token), userAgent: 'Mobile Safari' });
      expect(JSON.stringify(rows[0])).not.toContain(session.token);

      const read = await readSession(session.token, { now: T0 });
      expect(read).toMatchObject({ user: { id: account.user.id }, workspace: { id: account.workspace.id }, role: 'owner' });
      expect(read!.user).not.toHaveProperty('passwordHash');
      expect(await readSession('wrong-token', { now: T0 })).toBeNull();
      expect(await readSession('', { now: T0 })).toBeNull();

      // Sliding expiry: within the first day nothing is written, afterwards it moves ahead.
      const sameDay = await readSession(session.token, { now: new Date(T0.getTime() + 23 * 60 * MINUTE) });
      expect(sameDay!.expiresAt.getTime()).toBe(session.expiresAt.getTime());
      const day20 = new Date(T0.getTime() + 20 * DAY);
      const slid = await readSession(session.token, { now: day20 });
      expect(slid!.expiresAt.getTime()).toBe(day20.getTime() + SESSION_TTL_MS);
      // Day 45 is past the original expiry but inside the extended one.
      const day45 = new Date(T0.getTime() + 45 * DAY);
      expect(await readSession(session.token, { now: day45 })).not.toBeNull();

      // Left unused for 30 days, it ends and is removed.
      const day76 = new Date(day45.getTime() + SESSION_TTL_MS);
      expect(await readSession(session.token, { now: day76 })).toBeNull();
      expect(await withSystem((tx) => tx.select().from(sessions).where(eq(sessions.userId, account.user.id)))).toEqual([]);

      // The retention sweep clears out what has expired and nothing else.
      const stale = await createSession(account.user.id, { now: T0 });
      const fresh = await createSession(account.user.id, { now: day20 });
      const purged = await purgeExpiredIdentityRecords({ now: new Date(T0.getTime() + SESSION_TTL_MS) });
      expect(purged.sessions).toBeGreaterThanOrEqual(1);
      expect(await readSession(stale.token, { now: T0 })).toBeNull();
      expect(await readSession(fresh.token, { now: day20 })).not.toBeNull();
      await destroySession(fresh.token);

      // Signing out.
      const next = await createSession(account.user.id, { now: T0 });
      expect(await readSession(next.token, { now: T0 })).not.toBeNull();
      await destroySession(next.token);
      expect(await readSession(next.token, { now: T0 })).toBeNull();
      await destroySession(next.token);
      await destroySession('');
      await expect(createSession('usr_missing', { now: T0 })).rejects.toBeInstanceOf(NotFoundError);
    });

    it('switches workspace only into a workspace the user belongs to', async () => {
      const ada = await signUp('Ada', 'Ada Studio');
      const bea = await signUp('Bea', 'Bea Studio');
      const session = await createSession(ada.user.id, { now: T0 });

      await expect(switchWorkspace(session.token, bea.workspace.id, { now: T0 })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(createSession(ada.user.id, { workspaceId: bea.workspace.id, now: T0 })).rejects.toBeInstanceOf(ForbiddenError);
      expect((await readSession(session.token, { now: T0 }))!.workspace!.id).toBe(ada.workspace.id);

      // Bea invites Ada as a viewer; now she can switch, with that role.
      const { token } = await createInvite(ownerCtx(bea), { email: ada.email, role: 'viewer' });
      await acceptInvite(token, {}, { now: T0, userId: ada.user.id });
      await switchWorkspace(session.token, bea.workspace.id, { now: T0 });
      expect(await readSession(session.token, { now: T0 })).toMatchObject({
        workspace: { id: bea.workspace.id },
        role: 'viewer',
      });

      // Removed again: the session falls back to her own workspace instead of keeping access.
      await removeMember(ownerCtx(bea), ada.user.id);
      expect(await readSession(session.token, { now: T0 })).toMatchObject({ workspace: { id: ada.workspace.id }, role: 'owner' });
      await expect(switchWorkspace(session.token, bea.workspace.id, { now: T0 })).rejects.toBeInstanceOf(ForbiddenError);

      await expect(switchWorkspace('not-a-session', ada.workspace.id, { now: T0 })).rejects.toBeInstanceOf(UnauthenticatedError);
      const expired = new Date(T0.getTime() + SESSION_TTL_MS);
      await expect(switchWorkspace(session.token, ada.workspace.id, { now: expired })).rejects.toBeInstanceOf(
        UnauthenticatedError,
      );
    });

    it('invites a new person once, by a link that expires', async () => {
      const clock = fixedClock(T0.toISOString());
      const owner = await signUp();
      const ctx = ownerCtx(owner, clock.now);
      const email = freshEmail();

      await expect(createInvite(asRole(ctx, 'editor'), { email, role: 'viewer' })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(createInvite(ctx, { email: 'nope', role: 'viewer' })).rejects.toBeInstanceOf(ValidationError);
      await expect(createInvite(ctx, { email, role: 'admin' as never })).rejects.toBeInstanceOf(ValidationError);
      await expect(createInvite(ctx, { email: owner.email, role: 'editor' })).rejects.toBeInstanceOf(ConflictError);

      const { invite, token } = await createInvite(ctx, { email: email.toUpperCase(), role: 'editor' });
      expect(invite).toMatchObject({ email, role: 'editor' });
      expect(invite.expiresAt.getTime() - T0.getTime()).toBe(INVITE_TTL_MS);
      // Only the hash of the token is stored.
      const [stored] = await withSystem((tx) => tx.select().from(invites).where(eq(invites.id, invite.id)));
      expect(stored).toMatchObject({ tokenHash: hashToken(token), acceptedAt: null, createdBy: owner.user.id });
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(await listInvites(ctx)).toHaveLength(1);
      expect(await previewInvite(token, { now: clock.now() })).toEqual({
        email,
        role: 'editor',
        workspaceName: owner.workspace.name,
        hasAccount: false,
      });
      expect(await previewInvite('wrong', { now: clock.now() })).toBeNull();

      // A new person needs a name and a password.
      await expect(acceptInvite(token, {}, { now: clock.now() })).rejects.toBeInstanceOf(ValidationError);
      await expect(acceptInvite(token, { name: 'Eve', password: 'short' }, { now: clock.now() })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(
        acceptInvite('not-the-token', { name: 'Eve', password: PASSWORD }, { now: clock.now() }),
      ).rejects.toMatchObject({ code: 'invite_not_found' });
      // None of those failed attempts used the invitation up.
      const accepted = await acceptInvite(token, { name: 'Eve Editor', password: PASSWORD }, { now: clock.now() });
      expect(accepted).toMatchObject({
        workspaceId: owner.workspace.id,
        role: 'editor',
        created: true,
        user: { email, name: 'Eve Editor' },
      });
      expect((await authenticate(email, PASSWORD, { now: T0 })).id).toBe(accepted.user.id);
      expect(await listMemberships(accepted.user.id)).toMatchObject([{ workspace: { id: owner.workspace.id }, role: 'editor' }]);
      // Demo workspaces are joined when an account registers itself, not through an invitation.

      // Single use.
      await expect(acceptInvite(token, { name: 'Mallory', password: PASSWORD }, { now: clock.now() })).rejects.toMatchObject({
        code: 'invite_used',
        status: 409,
      });
      expect(await previewInvite(token, { now: clock.now() })).toBeNull();
      expect(await listInvites(ctx)).toEqual([]);
      expect((await listMembers(ctx)).map((m) => [m.email, m.role])).toEqual([
        [owner.email, 'owner'],
        [email, 'editor'],
      ]);
      const actions = (await listActivity(ctx)).map((a) => a.action);
      expect(actions).toEqual(['member.joined', 'member.invited', 'workspace.created']);
      // The trail never contains the invited address.
      expect(JSON.stringify(await listActivity(ctx))).not.toContain(email);

      // Expiry.
      const lateEmail = freshEmail();
      const late = await createInvite(ctx, { email: lateEmail, role: 'viewer' });
      clock.advance(INVITE_TTL_MS);
      await expect(acceptInvite(late.token, { name: 'Late', password: PASSWORD }, { now: clock.now() })).rejects.toMatchObject({
        code: 'invite_expired',
        status: 410,
      });
      expect(await listInvites(ctx)).toEqual([]);
      const [nobody] = await withSystem((tx) => tx.select().from(users).where(eq(users.email, lateEmail)));
      expect(nobody).toBeUndefined();
    });

    it('accepts an invitation exactly once when two people use the link together', async () => {
      const owner = await signUp();
      const ctx = ownerCtx(owner);
      const email = freshEmail();
      const { token } = await createInvite(ctx, { email, role: 'viewer' });
      const results = await Promise.allSettled([
        acceptInvite(token, { name: 'First', password: PASSWORD }, { now: T0 }),
        acceptInvite(token, { name: 'Second', password: PASSWORD }, { now: T0 }),
        acceptInvite(token, { name: 'Third', password: PASSWORD }, { now: T0 }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'invite_used' });
      expect((await listMembers(ctx)).filter((m) => m.email === email)).toHaveLength(1);
    });

    it('attaches an existing account without touching its password, and replaces older links', async () => {
      const owner = await signUp('Ada', 'Ada Studio');
      const guest = await signUp('Gus', 'Gus Studio');
      const ctx = ownerCtx(owner);

      const old = await createInvite(ctx, { email: guest.email, role: 'viewer' });
      const current = await createInvite(ctx, { email: guest.email, role: 'editor' });
      // The newest link is the only one that works.
      await expect(acceptInvite(old.token, {}, { now: T0 })).rejects.toMatchObject({ code: 'invite_not_found' });
      expect(await listInvites(ctx)).toHaveLength(1);
      expect((await previewInvite(current.token, { now: T0 }))?.hasAccount).toBe(true);

      // Whoever holds the link cannot enrol the account, or take it over, through it: not
      // without being signed in, and not signed in as somebody else.
      const stolen = { name: 'Mallory', password: 'attacker password' };
      await expect(acceptInvite(current.token, stolen, { now: T0 })).rejects.toBeInstanceOf(UnauthenticatedError);
      await expect(acceptInvite(current.token, stolen, { now: T0, userId: owner.user.id })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      expect((await listMemberships(guest.user.id)).map((m) => m.workspace.id)).not.toContain(owner.workspace.id);
      // A refused try does not use the invitation up. The invited account accepts it itself.
      const accepted = await acceptInvite(current.token, stolen, { now: T0, userId: guest.user.id });
      expect(accepted).toMatchObject({ created: false, role: 'editor', user: { id: guest.user.id, name: 'Gus' } });
      await expect(authenticate(guest.email, 'attacker password', { now: T0 })).rejects.toBeInstanceOf(UnauthenticatedError);
      expect((await authenticate(guest.email, PASSWORD, { now: T0 })).id).toBe(guest.user.id);
      // Her own workspace stays first: it is the one a new session opens in.
      const real = (await listMemberships(guest.user.id)).filter((m) => !m.workspace.isDemo);
      expect(real.map((m) => [m.workspace.name, m.role])).toEqual([
        ['Gus Studio', 'owner'],
        ['Ada Studio', 'editor'],
      ]);
      expect((await createSession(guest.user.id, { now: T0 })).activeWorkspaceId).toBe(guest.workspace.id);

      // An invitation can be withdrawn.
      const withdrawn = await createInvite(ctx, { email: freshEmail(), role: 'viewer' });
      await expect(revokeInvite(asRole(ctx, 'editor'), withdrawn.invite.id)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await revokeInvite(ctx, withdrawn.invite.id)).toBe(true);
      expect(await revokeInvite(ctx, withdrawn.invite.id)).toBe(false);
      await expect(acceptInvite(withdrawn.token, { name: 'X', password: PASSWORD }, { now: T0 })).rejects.toMatchObject({
        code: 'invite_not_found',
      });
      // Another workspace cannot withdraw or see it.
      const elsewhere = await createInvite(ctx, { email: freshEmail(), role: 'viewer' });
      expect(await revokeInvite(ownerCtx(guest), elsewhere.invite.id)).toBe(false);
      expect(await listInvites(ownerCtx(guest))).toEqual([]);
    });

    it('never removes or demotes the last owner', async () => {
      const owner = await signUp();
      const ctx = ownerCtx(owner);
      const editor = await createTestMember(ctx, 'editor', 'Eve Editor');

      await expect(changeMemberRole(ctx, owner.user.id, 'editor')).rejects.toBeInstanceOf(ConflictError);
      await expect(changeMemberRole(ctx, owner.user.id, 'viewer')).rejects.toBeInstanceOf(ConflictError);
      await expect(removeMember(ctx, owner.user.id)).rejects.toBeInstanceOf(ConflictError);
      expect((await listMembers(ctx)).find((m) => m.userId === owner.user.id)?.role).toBe('owner');

      // Only owners manage members.
      await expect(changeMemberRole(editor.ctx, owner.user.id, 'viewer')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(removeMember(editor.ctx, owner.user.id)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(changeMemberRole(ctx, 'usr_missing', 'viewer')).rejects.toBeInstanceOf(NotFoundError);
      await expect(removeMember(ctx, 'usr_missing')).rejects.toBeInstanceOf(NotFoundError);
      await expect(changeMemberRole(ctx, editor.user.id, 'boss' as never)).rejects.toBeInstanceOf(ValidationError);

      // With a second owner the first may step down or leave.
      expect(await changeMemberRole(ctx, editor.user.id, 'owner')).toMatchObject({
        userId: editor.user.id,
        role: 'owner',
        name: 'Eve Editor',
      });
      expect((await changeMemberRole(ctx, owner.user.id, 'editor')).role).toBe('editor');
      // … and now Eve is the last owner.
      const eve = asRole(editor.ctx, 'owner');
      await expect(changeMemberRole(eve, editor.user.id, 'editor')).rejects.toBeInstanceOf(ConflictError);
      await expect(removeMember(eve, editor.user.id)).rejects.toBeInstanceOf(ConflictError);
      await removeMember(eve, owner.user.id);
      expect((await listMembers(eve)).map((m) => [m.userId, m.role])).toEqual([[editor.user.id, 'owner']]);

      const actions = (await listActivity(eve)).map((a) => a.action);
      expect(actions.filter((a) => a === 'member.role_changed')).toHaveLength(2);
      expect(actions.filter((a) => a === 'member.removed')).toHaveLength(1);
      await expect(
        listMembers({ ...eve, actor: { type: 'public', id: null, role: null, name: 'Visitor' } }),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('keeps an owner when two owners demote each other at the same moment', async () => {
      const owner = await signUp();
      const ctx = ownerCtx(owner);
      const second = await createTestMember(ctx, 'owner', 'Second Owner');
      const results = await Promise.allSettled([
        changeMemberRole(ctx, second.user.id, 'editor'),
        changeMemberRole(second.ctx, owner.user.id, 'editor'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const owners = await withSystem((tx) => tx.select().from(memberships).where(eq(memberships.workspaceId, ctx.workspaceId)));
      expect(owners.filter((m) => m.role === 'owner')).toHaveLength(1);
    });
  });

  describe(`first account race (${label})`, () => {
    useTestDb({ postgres });
    afterEach(() => resetLoginLimiter());

    it('lets exactly one of several simultaneous first sign-ups through', async () => {
      delete process.env.ALLOW_SIGNUP;
      const results = await Promise.allSettled(
        ['a', 'b', 'c', 'd'].map((n) =>
          registerAccount({
            email: `${n}@example.test`,
            name: n.toUpperCase(),
            password: PASSWORD,
            workspaceName: `${n} studio`,
          }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'signup_closed' });
      expect(await withSystem((tx) => tx.select({ id: users.id }).from(users))).toHaveLength(1);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
