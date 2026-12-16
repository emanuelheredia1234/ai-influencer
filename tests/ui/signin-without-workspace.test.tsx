/**
 * An account that has lost its last workspace: sign-in answers with a plain message and
 * starts no session, and a browser still holding a session for it is told why on /login.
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
  headers: async () => new Headers({ 'user-agent': 'test', 'x-forwarded-for': '203.0.113.20' }),
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect:${url}`), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

type Core = typeof import('@/server/core');
let owner: { core: Core; ctx: ReturnType<Core['buildCtx']> } | undefined;
let invited = 0;

/** A fresh member of the owner's workspace (the database lives for the whole file). */
async function member() {
  const core = await import('@/server/core');
  core.resetLoginLimiter();
  if (!owner) {
    const made = await core.registerAccount({ email: 'olu@example.test', name: 'Olu', password: 'olu has a long password', workspaceName: 'Olu Co' });
    owner = { core, ctx: core.buildCtx(made.workspace, { type: 'user', id: made.user.id, role: 'owner', name: made.user.name }) };
  }
  invited += 1;
  const email = `kim${invited}@example.test`;
  const { token } = await core.createInvite(owner.ctx, { email, role: 'editor' });
  const accepted = await core.acceptInvite(token, { name: 'Kim', password: 'kim has a long password' });
  return { core, ownerCtx: owner.ctx, kim: accepted.user, email };
}

describe('sign-in for an account without any workspace', () => {
  useTestDb();

  beforeEach(() => {
    jar.clear();
  });

  it('answers with a plain message and starts no session', async () => {
    const { core, ownerCtx, kim, email } = await member();
    await core.removeMember(ownerCtx, kim.id);
    const { signInAction } = await import('@/app/(auth)/actions');
    const { NO_WORKSPACE_MESSAGE } = await import('@/app/(auth)/_lib/no-workspace');

    const result = await signInAction(null, form({ email, password: 'kim has a long password' }));
    expect(result).toMatchObject({ ok: false, code: 'no_workspace', message: NO_WORKSPACE_MESSAGE });
    expect(jar.has(core.SESSION_COOKIE)).toBe(false);
  });

  it('does not reveal the missing workspace to someone with the wrong password', async () => {
    const { core, ownerCtx, kim, email } = await member();
    await core.removeMember(ownerCtx, kim.id);
    const { signInAction } = await import('@/app/(auth)/actions');

    const result = await signInAction(null, form({ email, password: 'not the password at all' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).not.toBe('no_workspace');
  });

  it('still signs a member in normally', async () => {
    const { core, email } = await member();
    const { signInAction } = await import('@/app/(auth)/actions');
    await expect(signInAction(null, form({ email, password: 'kim has a long password' }))).rejects.toThrow('redirect:/app');
    expect(jar.has(core.SESSION_COOKIE)).toBe(true);
  });

  it('lets /login explain a session whose account was removed while signed in', async () => {
    const { core, ownerCtx, kim } = await member();
    const { signedInWithoutWorkspace } = await import('@/app/(auth)/_lib/no-workspace');
    const session = await core.createSession(kim.id);
    jar.set(core.SESSION_COOKIE, session.token);
    expect(await signedInWithoutWorkspace()).toBe(false);

    await core.removeMember(ownerCtx, kim.id);
    expect(await core.getOptionalCtx()).toBeNull();
    expect(await signedInWithoutWorkspace()).toBe(true);

    jar.clear();
    expect(await signedInWithoutWorkspace()).toBe(false);
  });
});
