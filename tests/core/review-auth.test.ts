import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { users } from '@/db/schema';
import { ForbiddenError, UnauthenticatedError } from '@/lib/errors';
import {
  acceptInvite,
  authenticate,
  changeMemberRole,
  createInvite,
  listInvites,
  listMembers,
  listMemberships,
  previewInvite,
  registerAccount,
  removeMember,
  resetLoginLimiter,
} from '@/server/core/auth';
import { buildCtx, type Ctx } from '@/server/core/context';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asSystem, createTestWorkspace } from '../helpers/factories';

/*
 * Account, invitation and sign-in cases that came out of an adversarial review: what
 * strangers can do to each other, and what happens when requests arrive at the same moment.
 */

const PASSWORD = 'correct horse battery';
const T0 = new Date('2026-12-10T18:00:00.000Z');

let counter = 0;
function freshEmail(who: string): string {
  counter += 1;
  return `${who}${counter}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

async function signUp(who: string) {
  const email = freshEmail(who);
  const account = await registerAccount({ email, name: who, password: PASSWORD, workspaceName: `${who} studio` }, { now: T0 });
  const ctx: Ctx = buildCtx(
    account.workspace,
    { type: 'user', id: account.user.id, role: 'owner', name: account.user.name },
    { now: () => T0 },
  );
  return { ...account, email, ctx };
}

async function outcomeOf(run: () => Promise<unknown>): Promise<'allowed' | 'refused'> {
  try {
    await run();
    return 'allowed';
  } catch {
    return 'refused';
  }
}

function suite(label: string, postgres: boolean) {
  describe(`review: accounts (${label})`, () => {
    useTestDb({ postgres });
    beforeEach(() => {
      resetLoginLimiter();
      process.env.ALLOW_SIGNUP = 'true';
    });
    afterEach(() => {
      delete process.env.ALLOW_SIGNUP;
    });

    /*
     * Every new account gets access to the demo workspace. With ALLOW_SIGNUP=true those
     * accounts are strangers, so that access is read-only: nobody owns the shared demo, sees
     * who else was let in, or can remove them.
     */
    it('does not hand strangers owner rights over one shared demo workspace', async () => {
      const demo = await createTestWorkspace({ name: 'Monday Map demo', isDemo: true });
      const ada = await signUp('ada');
      const bea = await signUp('bea');

      const adaInDemo = (await listMemberships(ada.user.id)).find((m) => m.workspace.isDemo);
      const adaCtx: Ctx = buildCtx(
        demo.workspace,
        { type: 'user', id: ada.user.id, role: adaInDemo?.role ?? null, name: ada.user.name },
        { now: () => T0 },
      );
      const seenByAda = await listMembers(adaCtx).then(
        (members) => members.map((m) => m.email),
        () => [] as string[],
      );
      const removedBea = await outcomeOf(() => removeMember(adaCtx, bea.user.id));

      expect({
        adaRoleInDemo: adaInDemo?.role ?? 'none',
        adaSeesBeaEmail: seenByAda.includes(bea.email),
        adaRemovesBea: removedBea,
      }).toEqual({ adaRoleInDemo: expect.not.stringMatching(/^owner$/), adaSeesBeaEmail: false, adaRemovesBea: 'refused' });
    });

    /*
     * The demo workspace has an owner of its own, the sample user the seed creates. Even that
     * role does not manage who is in it: the sample workspace is shared, its membership is
     * decided by sign-up alone. People in it see its sample members and themselves.
     */
    it('keeps the membership of a demo workspace closed, whoever asks', async () => {
      const demo = await createTestWorkspace({ name: 'Monday Map demo', isDemo: true });
      await withSystem((tx) => tx.update(users).set({ isDemo: true }).where(eq(users.id, demo.user.id)));
      const ada = await signUp('ada');
      const bea = await signUp('bea');
      const sampleOwner = demo.ctx;

      for (const refused of [
        () => createInvite(sampleOwner, { email: freshEmail('outsider'), role: 'owner' }),
        () => changeMemberRole(sampleOwner, ada.user.id, 'owner'),
        () => removeMember(sampleOwner, bea.user.id),
      ]) {
        await expect(refused()).rejects.toBeInstanceOf(ForbiddenError);
      }
      expect(await listInvites(sampleOwner)).toEqual([]);
      expect((await listMembers(sampleOwner)).map((m) => m.email)).toEqual([demo.user.email]);
      const adaCtx: Ctx = buildCtx(demo.workspace, { type: 'user', id: ada.user.id, role: 'viewer', name: 'ada' });
      expect((await listMembers(adaCtx)).map((m) => m.email).sort()).toEqual([ada.email, demo.user.email].sort());
      // The system (the demo seed, support tooling) still sees and manages everyone.
      expect(await listMembers(asSystem(sampleOwner))).toHaveLength(3);
      await removeMember(asSystem(sampleOwner), bea.user.id);
      expect((await listMemberships(bea.user.id)).map((m) => m.workspace.id)).not.toContain(demo.workspace.id);
    });

    /*
     * For an email that already has an account, holding the invitation link is not enough:
     * the caller has to be that account. Otherwise the inviting owner (or anyone the link was
     * forwarded to) could enrol somebody in a workspace and read their profile back.
     */
    it('does not enrol an existing account on the say-so of whoever holds the invitation link', async () => {
      const owner = await signUp('owner');
      const victim = await signUp('victim');

      const { token } = await createInvite(owner.ctx, { email: victim.email, role: 'viewer' });
      // The owner (or anyone the link was forwarded to) "accepts" without being signed in as the victim.
      const accepted = await acceptInvite(token, {}, { now: T0 }).then(
        (result) => ({ joined: true, profileReturned: result.user.name as string | null }),
        () => ({ joined: false, profileReturned: null as string | null }),
      );
      const victimWorkspaces = (await listMemberships(victim.user.id)).map((m) => m.workspace.id);

      expect({ accepted, enrolled: victimWorkspaces.includes(owner.workspace.id) }).toEqual({
        accepted: { joined: false, profileReturned: null },
        enrolled: false,
      });

      // Not signed in, or signed in as someone else: refused, and the link is not used up.
      await expect(acceptInvite(token, { name: 'x', password: PASSWORD }, { now: T0 })).rejects.toBeInstanceOf(
        UnauthenticatedError,
      );
      await expect(acceptInvite(token, {}, { now: T0, userId: owner.user.id })).rejects.toBeInstanceOf(ForbiddenError);
      // The invited account itself accepts.
      expect(await acceptInvite(token, {}, { now: T0, userId: victim.user.id })).toMatchObject({
        created: false,
        role: 'viewer',
        workspaceId: owner.workspace.id,
        user: { id: victim.user.id },
      });
    });

    /*
     * The password check is slow and awaited. A try therefore has to be counted BEFORE it is
     * checked, or guesses sent at the same moment all get through on the same reading of the
     * count and "five tries per 15 minutes" bounds nothing.
     */
    it('limits wrong passwords that arrive at the same moment, not only one after another', async () => {
      const account = await signUp('target');
      const burst = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) => authenticate(account.email, `parallel guess ${i}`, { now: T0 })),
      );
      const checked = burst.filter(
        (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'unauthenticated',
      ).length;
      // At most five guesses may be compared against the stored password in one window.
      expect(checked).toBeLessThanOrEqual(5);
    });

    if (postgres) {
      /*
       * "The newest link is the only one that works" also when several invitations for one
       * email are created at the same moment: a unique key on (workspace, email) for unanswered
       * invitations, written with insert-or-replace.
       */
      it('leaves one working invitation link per email when several are created at once', async () => {
        const owner = await signUp('inviter');
        const email = freshEmail('invitee');
        // A fix may let every call succeed (replacing the link) or refuse the losers; both are fine.
        const attempts = await Promise.allSettled(
          Array.from({ length: 6 }, () => createInvite(owner.ctx, { email, role: 'editor' })),
        );
        const tokens = attempts.flatMap((a) => (a.status === 'fulfilled' ? [a.value.token] : []));
        const working = (await Promise.all(tokens.map((token) => previewInvite(token, { now: T0 })))).filter(Boolean).length;
        expect({ working, listed: (await listInvites(owner.ctx)).length }).toEqual({ working: 1, listed: 1 });
      });
    }
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
