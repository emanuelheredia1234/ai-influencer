/**
 * Review: signing in to an account that no longer belongs to any workspace.
 *
 * A member removed from their only workspace still has a valid password. `signInAction`
 * accepts it, starts a session and redirects to /app. The console layout (`getPageCtx` →
 * `getCtx`) finds no workspace for that session and redirects to /login; the login page
 * (`getOptionalCtx` is null) shows the empty sign-in form again with no message. The person
 * is told nothing: the right password just bounces back to the same form, forever.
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
  headers: async () => new Headers({ 'user-agent': 'review-test', 'x-forwarded-for': '203.0.113.10' }),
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

async function run<T>(work: () => Promise<T>): Promise<{ redirectedTo: string | null; result: T | null }> {
  try {
    return { redirectedTo: null, result: await work() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('redirect:')) return { redirectedTo: message.slice('redirect:'.length), result: null };
    throw error;
  }
}

describe('review: sign-in for an account without any workspace', () => {
  useTestDb();

  beforeEach(() => {
    jar.clear();
  });

  it('tells the person why instead of bouncing them between /app and /login', async () => {
    const core = await import('@/server/core');
    const { signInAction } = await import('@/app/(auth)/actions');
    core.resetLoginLimiter();

    const ada = await core.registerAccount({ email: 'ada@example.test', name: 'Ada', password: 'ada has a long password', workspaceName: 'Ada Co' });
    const adaCtx = core.buildCtx(ada.workspace, { type: 'user', id: ada.user.id, role: 'owner', name: ada.user.name });
    const { token } = await core.createInvite(adaCtx, { email: 'ben@example.test', role: 'editor' });
    const accepted = await core.acceptInvite(token, { name: 'Ben', password: 'ben has a long password' });
    await core.removeMember(adaCtx, accepted.user.id);
    expect(await core.listMemberships(accepted.user.id)).toHaveLength(0);

    const outcome = await run(() => signInAction(null, form({ email: 'ben@example.test', password: 'ben has a long password' })));

    if (outcome.redirectedTo === '/app') {
      // What happens next on the real site: the console cannot build a context for this
      // session, so the layout sends the person straight back to the sign-in form.
      expect(await core.getOptionalCtx()).toBeNull();
    }
    // Once fixed: the sign-in form answers with a plain message (or the person lands on a page
    // that explains it), and no console redirect loop starts.
    expect(outcome.redirectedTo, 'the right password led to /app, which redirects back to /login with no message').not.toBe('/app');
    if (outcome.result) expect(outcome.result.ok).toBe(false);
  });
});
