/**
 * Review: the invitation flow for an email that already has an account
 * (task item 3: "/invite/[token] … accept with name and password, or sign in when the account exists").
 *
 * `acceptInviteAction` checks the account's password and then calls core `acceptInvite(token, {})`
 * without `opts.userId`. Core refuses that for an existing account ("holding the link is not
 * enough"), so the right password can never accept the invitation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTestDb } from '../helpers/db';

const jar = new Map<string, string>();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    has: (name: string) => jar.has(name),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => new Headers({ 'user-agent': 'review-test', 'x-forwarded-for': '203.0.113.9' }),
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect:${url}`), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const PASSWORD_ADA = 'ada has a long password';
const PASSWORD_BEN = 'ben has another long password';

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

/** Run an action; report where it redirected to, or the result it returned. */
async function run<T>(work: () => Promise<T>): Promise<{ redirectedTo: string | null; result: T | null }> {
  try {
    return { redirectedTo: null, result: await work() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('redirect:')) return { redirectedTo: message.slice('redirect:'.length), result: null };
    throw error;
  }
}

describe('review: accepting an invitation with an existing account', () => {
  useTestDb();

  beforeEach(() => {
    jar.clear();
  });

  it('the right password of the invited account accepts the invitation and signs in', async () => {
    process.env.ALLOW_SIGNUP = 'true';
    const core = await import('@/server/core');
    const { acceptInviteAction } = await import('@/app/(auth)/actions');
    core.resetLoginLimiter();

    const ada = await core.registerAccount({ email: 'ada@example.test', name: 'Ada', password: PASSWORD_ADA, workspaceName: 'Ada Co' });
    const ben = await core.registerAccount({ email: 'ben@example.test', name: 'Ben', password: PASSWORD_BEN, workspaceName: 'Ben Co' });
    const adaCtx = core.buildCtx(ada.workspace, { type: 'user', id: ada.user.id, role: 'owner', name: ada.user.name });
    const { token } = await core.createInvite(adaCtx, { email: 'ben@example.test', role: 'editor' });

    const preview = await core.previewInvite(token);
    expect(preview?.hasAccount).toBe(true);

    // A wrong password is refused with the generic message and does not use the invitation up.
    const wrong = await run(() => acceptInviteAction(null, form({ token, password: 'not the password at all' })));
    expect(wrong.redirectedTo).toBeNull();
    expect(wrong.result).toMatchObject({ ok: false, message: 'That email and password do not match.' });
    expect(await core.previewInvite(token)).not.toBeNull();

    // The right password: the page says "Enter its password to accept the invitation and sign in".
    const right = await run(() => acceptInviteAction(null, form({ token, password: PASSWORD_BEN })));
    expect(right.result, `the action answered ${JSON.stringify(right.result)} instead of redirecting`).toBeNull();
    expect(right.redirectedTo).toBe('/app');

    const memberships = await core.listMemberships(ben.user.id);
    expect(memberships.map((membership) => membership.workspace.id)).toContain(ada.workspace.id);
    expect(jar.has(core.SESSION_COOKIE)).toBe(true);
    // The invitation never changes the existing account's password.
    await expect(core.authenticate('ben@example.test', PASSWORD_BEN)).resolves.toMatchObject({ id: ben.user.id });
  });
});
