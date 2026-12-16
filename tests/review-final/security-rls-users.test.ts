/**
 * Review (security, RLS): the `users` policy lets a workspace-scoped transaction read every user
 * who is a member of that workspace. Every registered account is added to the demo workspace as
 * a viewer, so a transaction scoped to the demo workspace (studio_app role) can read the email,
 * name and scrypt password hash of every account of the deployment. The application layer hides
 * them (`listMembers`), but row-level security is the layer meant to hold when application code
 * forgets a filter, and here it does not. `password_hash` is readable by studio_app at all.
 *
 * Expected: studio_app cannot read `password_hash`, and in a demo workspace scope it sees only
 * the sample users (and at most the acting user), not other real accounts.
 */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { users, workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS } from '@/db/types';
import { newId } from '@/lib/ids';
import { buildCtx, registerAccount } from '@/server/core';
import { useTestDb as attachTestDb } from '../helpers/db';

const db = attachTestDb({ postgres: true });

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.ALLOW_SIGNUP;
  process.env.ALLOW_SIGNUP = 'true';
});
afterEach(() => {
  if (saved === undefined) delete process.env.ALLOW_SIGNUP;
  else process.env.ALLOW_SIGNUP = saved;
});

describe('review security: users row-level policy', () => {
  it('a demo-workspace scope cannot read other real accounts or any password hash', async () => {
    expect(db.engine().rlsMode).toBe('role');
    const [demo] = await withSystem((tx) =>
      tx
        .insert(workspaces)
        .values({ id: newId('workspace'), name: 'Sample studio', slug: `sample-${Date.now()}`, isDemo: true, settings: DEFAULT_WORKSPACE_SETTINGS })
        .returning(),
    );
    const alice = await registerAccount({ email: 'alice@example.test', name: 'Alice', password: 'alice-password-1', workspaceName: 'Alice studio' });
    const bob = await registerAccount({ email: 'bob@example.test', name: 'Bob', password: 'bob-password-12', workspaceName: 'Bob studio' });

    // Alice browsing the sample workspace (she is a viewer there, like every account).
    const ctx = buildCtx(demo!, { type: 'user', id: alice.user.id, role: 'viewer', name: 'Alice' });
    const seen = await ctx.db((tx) => tx.select({ email: users.email, hash: users.passwordHash }).from(users).where(eq(users.isDemo, false)));

    expect(seen.map((u) => u.email)).not.toContain(bob.user.email);
    expect(seen.every((u) => !u.hash || !u.hash.startsWith('scrypt$'))).toBe(true);
  });
});
