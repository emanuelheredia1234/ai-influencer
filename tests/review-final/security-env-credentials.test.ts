/**
 * Review (security, tenancy): `resolveCredential` falls back to the deployment's environment
 * keys for every non-demo workspace. With ALLOW_SIGNUP=true any stranger who registers gets a
 * workspace that resolves the operator's UPLOAD_POST_API_KEY, STRIPE_SECRET_KEY, Anthropic and
 * Resend keys. For Upload-Post that is a cross-tenant leak, not only a cost one: `syncAccounts`
 * mirrors every profile the key can see (`provider.listProfiles()`), i.e. the operator's
 * connected social accounts, into the stranger's workspace, where they can be access-tested and
 * published to. Settings → Connections also shows them as "configured from the environment".
 *
 * Expected: environment keys apply to the deployment's own (first) workspace, or to workspaces
 * the operator opts in; a workspace created through open sign-up resolves only its own keys.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCtx, registerAccount } from '@/server/core';
import { resolveCredential } from '@/server/providers/credentials';
import { useTestDb as attachTestDb } from '../helpers/db';

attachTestDb();

const saved: Record<string, string | undefined> = {};
const KEYS = { ALLOW_SIGNUP: 'true', UPLOAD_POST_API_KEY: 'up_operator_key_123456', STRIPE_SECRET_KEY: 'sk_test_operator_123456' };

beforeEach(() => {
  for (const [k, v] of Object.entries(KEYS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const k of Object.keys(KEYS)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('review security: deployment keys and open sign-up', () => {
  it('a self-registered stranger does not inherit the operator’s Upload-Post and Stripe keys', async () => {
    await registerAccount({ email: 'operator@example.test', name: 'Operator', password: 'operator-password-1', workspaceName: 'Operator studio' });
    const stranger = await registerAccount({ email: 'stranger@example.test', name: 'Stranger', password: 'stranger-password-1', workspaceName: 'Stranger studio' });
    const ctx = buildCtx(stranger.workspace, { type: 'user', id: stranger.user.id, role: 'owner', name: stranger.user.name });

    expect(await resolveCredential(ctx, 'upload_post')).toBeNull();
    expect(await resolveCredential(ctx, 'stripe')).toBeNull();
  });
});
