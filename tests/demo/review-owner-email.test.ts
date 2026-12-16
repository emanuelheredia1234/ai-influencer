/**
 * Review: the sample owner is found by email. A real account registered with that email before
 * the seed runs (SEED_DEMO=false at first, or a sign-up during the 30-50 s the boot seed takes
 * before it inserts the owner) must not become the owner of the shared sample workspace.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { listMemberships, registerAccount } from '@/server/core';
import { DEMO_OWNER_EMAIL, ensureDemoWorkspace } from '@/server/demo';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb();

let userId = '';

beforeAll(async () => {
  const { user } = await registerAccount({ email: DEMO_OWNER_EMAIL, name: 'Someone', password: 'a long passphrase here', workspaceName: 'Someone Shop' });
  userId = user.id;
  await ensureDemoWorkspace();
}, 240_000);

describe('sample owner identity', () => {
  it('a real account using the sample owner email is only a viewer of the samples', async () => {
    const roles = (await listMemberships(userId)).filter((m) => m.workspace.isDemo).map((m) => m.role);
    expect(roles.length).toBeGreaterThan(0);
    expect(roles.every((r) => r === 'viewer')).toBe(true);
  });
});
