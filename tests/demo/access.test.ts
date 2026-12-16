/**
 * The demo workspaces are shared, read-only samples that never reach a real provider:
 * - every real account sees them as a viewer only (also accounts that existed before the seed);
 * - they always use the simulators, even when the deployment has real keys (I3).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { aiRequests, orders, publications, users, workspaces } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { authenticate, buildCtx, listMemberships, registerAccount, requireRole, systemCtx, type Ctx } from '@/server/core';
import { DEMO_OWNER_EMAIL, DEMO_WORKSPACE_NAME, ensureDemoWorkspace, type EnsureDemoResult } from '@/server/demo';
import { createProduct } from '@/server/evidence';
import { describeEmailConnection } from '@/server/providers/email';
import { resolveLlmSelection } from '@/server/providers/llm';
import { describePaymentsConnection, getPaymentProvider } from '@/server/providers/payments';
import { describePublishingConnection, getPublishingProvider } from '@/server/providers/publishing';
import { useTestDb as attachTestDb } from '../helpers/db';
import { SEED_TIMEOUT_MS } from './helpers';

attachTestDb({ postgres: true });

const FAKE_KEYS: Record<string, string> = {
  ANTHROPIC_API_KEY: 'sk-ant-should-never-be-used',
  GEMINI_API_KEY: 'gemini-should-never-be-used',
  STRIPE_SECRET_KEY: 'sk_test_should_never_be_used',
  STRIPE_WEBHOOK_SECRET: 'whsec_should_never_be_used',
  UPLOAD_POST_API_KEY: 'upload-post-should-never-be-used',
  RESEND_API_KEY: 're_should_never_be_used',
  EMAIL_PROVIDER: 'resend',
};

let early: { userId: string };
let seeded: EnsureDemoResult;

beforeAll(async () => {
  // An account that exists before the demo is created.
  const { user } = await registerAccount({ email: 'early@example.test', name: 'Early Owner', password: 'a long passphrase', workspaceName: 'Early Shop' });
  early = { userId: user.id };
  // Real-looking keys in the environment while the seed runs: nothing may use them.
  Object.assign(process.env, FAKE_KEYS);
  seeded = await ensureDemoWorkspace();
}, SEED_TIMEOUT_MS);

afterAll(() => {
  for (const key of Object.keys(FAKE_KEYS)) delete process.env[key];
});

async function viewerCtx(userId: string): Promise<Ctx> {
  const membership = (await listMemberships(userId)).find((m) => m.workspace.name === DEMO_WORKSPACE_NAME);
  expect(membership?.role).toBe('viewer');
  const [row] = await withSystem((tx) => tx.select().from(workspaces).where(eq(workspaces.id, membership!.workspace.id)));
  return buildCtx(row!, { type: 'user', id: userId, role: membership!.role, name: 'Viewer' });
}

describe('demo isolation', () => {
  it('a registered account sees both samples as a viewer only, before and after the seed', async () => {
    // Registered before the seed: added as a viewer when the seed ran.
    const earlyMemberships = await listMemberships(early.userId);
    expect(earlyMemberships.map((m) => [m.workspace.isDemo, m.role])).toEqual([
      [false, 'owner'],
      [true, 'viewer'],
      [true, 'viewer'],
    ]);

    // Registered after: registration adds the samples as viewer memberships.
    process.env.ALLOW_SIGNUP = 'true';
    try {
      const { user } = await registerAccount({ email: 'later@example.test', name: 'Later Owner', password: 'another long passphrase', workspaceName: 'Later Shop' });
      const later = await listMemberships(user.id);
      expect(later.filter((m) => m.workspace.isDemo).map((m) => m.role)).toEqual(['viewer', 'viewer']);
      expect(later.filter((m) => m.workspace.isDemo).map((m) => m.workspace.id).sort()).toEqual([...seeded.workspaceIds].sort());

      const viewer = await viewerCtx(user.id);
      expect(viewer.workspace.isDemo).toBe(true);
      requireRole(viewer, 'viewer');
      expect(() => requireRole(viewer, 'editor')).toThrow(ForbiddenError);
      await expect(createProduct(viewer, { name: 'Not allowed' })).rejects.toBeInstanceOf(ForbiddenError);
    } finally {
      delete process.env.ALLOW_SIGNUP;
    }
  });

  it('the sample owner account can never sign in, and does not count as the first account', async () => {
    await expect(authenticate(DEMO_OWNER_EMAIL, 'anything at all')).rejects.toMatchObject({ code: 'unauthenticated' });
    const [owner] = await withSystem((tx) => tx.select().from(users).where(eq(users.email, DEMO_OWNER_EMAIL)));
    expect(owner).toMatchObject({ isDemo: true });
  });
});

describe('demo always uses simulators (I3)', () => {
  it('every provider of a sample workspace is its simulator, whatever keys the environment holds', async () => {
    for (const id of seeded.workspaceIds) {
      const ctx = await systemCtx(id);
      expect(ctx.workspace.isDemo).toBe(true);
      expect((await resolveLlmSelection(ctx)).provider).toBe('simulator');
      expect((await getPaymentProvider(ctx)).id).toBe('mock');
      expect((await getPublishingProvider(ctx)).id).toBe('simulator');
      expect((await describePaymentsConnection(ctx)).mode).toBe('simulated');
      expect((await describePublishingConnection(ctx)).mode).toBe('simulated');
      expect((await describeEmailConnection(ctx)).mode).not.toBe('live');
    }
  });

  it('the seed itself ran on simulators only: model calls, payments and posts', async () => {
    const rows = await withSystem(async (tx) => ({
      ai: await tx.select({ provider: aiRequests.provider, costMicros: aiRequests.costMicros, workspaceId: aiRequests.workspaceId }).from(aiRequests),
      orders: await tx.select({ provider: orders.provider, isDemo: orders.isDemo, workspaceId: orders.workspaceId }).from(orders),
      posts: await tx.select({ provider: publications.providerResult, workspaceId: publications.workspaceId }).from(publications),
    }));
    const inDemo = <T extends { workspaceId: string }>(list: T[]) => list.filter((r) => seeded.workspaceIds.includes(r.workspaceId));
    expect(inDemo(rows.ai).length).toBeGreaterThan(0);
    expect(inDemo(rows.ai).every((r) => r.provider === 'simulator' && r.costMicros === 0)).toBe(true);
    expect(inDemo(rows.orders).length).toBeGreaterThan(0);
    expect(inDemo(rows.orders).every((o) => o.provider === 'mock' && o.isDemo)).toBe(true);
    expect(inDemo(rows.posts).length).toBeGreaterThan(0);
  });
});
