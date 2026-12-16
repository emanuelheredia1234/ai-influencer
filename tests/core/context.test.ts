import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentScope, withSystem } from '@/db/client';
import { DEFAULT_WORKSPACE_SETTINGS, type Role } from '@/db/types';
import { ForbiddenError, NestedScopeError, NotFoundError } from '@/lib/errors';
import { SESSION_COOKIE, clearSessionCookie, createSession, setSessionCookie } from '@/server/core/auth';
import {
  actorLabel,
  buildCtx,
  getCtx,
  getOptionalCtx,
  hasRole,
  publicCtx,
  requireRole,
  resolveWorkspaceSettings,
  systemCtx,
  type Ctx,
} from '@/server/core/context';
import { useTestDb } from '../helpers/db';
import { asPublic, asRole, asSystem, createTestMember, createTestWorkspace, fixedClock } from '../helpers/factories';

// The request's cookie jar and Next's redirect, as the two lazily imported modules expose them.
const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  set: [] as { name: string; value: string; options: Record<string, unknown> }[],
  deleted: [] as string[],
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      jar.set.push({ name, value, options });
      jar.values.set(name, value);
    },
    delete: (name: string) => {
      jar.deleted.push(name);
      jar.values.delete(name);
    },
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

describe('context', () => {
  useTestDb();
  beforeEach(() => {
    jar.values.clear();
    jar.set.length = 0;
    jar.deleted.length = 0;
  });

  it('builds a context whose db is the workspace scope and whose clock can be injected', async () => {
    const clock = fixedClock('2026-12-10T18:00:00.000Z');
    const { ctx, workspace, user } = await createTestWorkspace({ name: 'Monday Map Studio', now: clock.now });
    expect(ctx.workspaceId).toBe(workspace.id);
    expect(ctx.workspace).toEqual({
      id: workspace.id,
      name: 'Monday Map Studio',
      slug: workspace.slug,
      isDemo: false,
      usesDeploymentKeys: true,
      settings: DEFAULT_WORKSPACE_SETTINGS,
      pausedAt: null,
    });
    expect(ctx.actor).toEqual({ type: 'user', id: user.id, role: 'owner', name: user.name });
    expect(ctx.now().toISOString()).toBe('2026-12-10T18:00:00.000Z');
    clock.advance(5000);
    expect(ctx.now().toISOString()).toBe('2026-12-10T18:00:05.000Z');

    // ctx.db is the workspace scope, and it is re-entrant.
    await ctx.db(async (outer) => {
      expect(currentScope()).toEqual({ kind: 'workspace', workspaceId: workspace.id });
      await ctx.db(async (inner) => {
        expect(inner).toBe(outer);
      });
      await expect(withSystem(async () => 1)).rejects.toBeInstanceOf(NestedScopeError);
    });
    expect(currentScope()).toBeNull();

    // Without an injected clock a context tells real time.
    const real = buildCtx(workspace, ctx.actor);
    expect(Math.abs(real.now().getTime() - Date.now())).toBeLessThan(5000);
  });

  it('ranks roles owner > editor > viewer', async () => {
    const { ctx } = await createTestWorkspace();
    const passes = (who: Ctx, role: Role) => hasRole(who, role);
    const table: [Ctx, boolean, boolean, boolean][] = [
      [asRole(ctx, 'owner'), true, true, true],
      [asRole(ctx, 'editor'), true, true, false],
      [asRole(ctx, 'viewer'), true, false, false],
      // System actors pass every check; public actors never pass.
      [asSystem(ctx), true, true, true],
      [asPublic(ctx), false, false, false],
      // A model may draft but never decide; a provider event has no role at all.
      [{ ...ctx, actor: { type: 'ai', id: null, role: null, name: 'Studio AI' } }, true, true, false],
      [{ ...ctx, actor: { type: 'webhook', id: null, role: null, name: 'Stripe' } }, false, false, false],
      // A user without a membership role passes nothing.
      [{ ...ctx, actor: { type: 'user', id: 'usr_x', role: null, name: 'Nobody' } }, false, false, false],
    ];
    for (const [who, viewer, editor, owner] of table) {
      expect([passes(who, 'viewer'), passes(who, 'editor'), passes(who, 'owner')]).toEqual([viewer, editor, owner]);
      for (const role of ['viewer', 'editor', 'owner'] as const) {
        if (passes(who, role)) expect(() => requireRole(who, role)).not.toThrow();
        else expect(() => requireRole(who, role)).toThrow(ForbiddenError);
      }
    }
    expect(() => requireRole(asRole(ctx, 'viewer'), 'editor')).toThrow('read-only');
    expect(() => requireRole(asRole(ctx, 'editor'), 'owner')).toThrow('Only the workspace owner');
    expect(actorLabel(ctx)).toBe(ctx.actor.id);
    expect(actorLabel(asSystem(ctx))).toBe('system');
    expect(actorLabel(asPublic(ctx))).toBe('public');
  });

  it('builds system and public contexts from a workspace id', async () => {
    const clock = fixedClock('2026-12-10T18:00:00.000Z');
    const { workspace, ctx } = await createTestWorkspace({ settings: { timezone: 'Europe/London', monthlyCapMinor: 5000 } });

    const system = await systemCtx(workspace.id, { now: clock.now });
    expect(system.actor).toEqual({ type: 'system', id: null, role: null, name: 'Studio' });
    expect(system.workspace.settings).toMatchObject({ timezone: 'Europe/London', monthlyCapMinor: 5000, currency: 'USD' });
    expect(system.now().toISOString()).toBe('2026-12-10T18:00:00.000Z');
    expect((await systemCtx(workspace.id, { actorId: 'usr_1', actorType: 'ai' })).actor).toEqual({
      type: 'ai',
      id: 'usr_1',
      role: null,
      name: 'Studio AI',
    });
    expect((await systemCtx(workspace.id, { actorType: 'webhook', actorName: 'Stripe' })).actor).toMatchObject({
      type: 'webhook',
      name: 'Stripe',
    });

    const anonymous = await publicCtx(workspace.id);
    expect(anonymous.actor).toEqual({ type: 'public', id: null, role: null, name: 'Visitor' });
    expect(anonymous.workspaceId).toBe(workspace.id);

    await expect(systemCtx('ws_missing')).rejects.toBeInstanceOf(NotFoundError);
    await expect(publicCtx('ws_missing')).rejects.toBeInstanceOf(NotFoundError);

    // Usable right after resolving the workspace in a system scope, and inside the workspace's own scope.
    const resolved = await withSystem(async () => (await systemCtx(workspace.id)).workspaceId);
    expect(resolved).toBe(workspace.id);
    expect(await ctx.db(async () => (await systemCtx(workspace.id)).workspaceId)).toBe(workspace.id);
    const other = await createTestWorkspace();
    await expect(ctx.db(() => systemCtx(other.workspace.id))).rejects.toBeInstanceOf(NestedScopeError);
  });

  it('fills in settings a stored workspace does not have yet', () => {
    expect(resolveWorkspaceSettings(null)).toEqual(DEFAULT_WORKSPACE_SETTINGS);
    const partial = resolveWorkspaceSettings({
      currency: 'EUR',
      retention: { clicksDays: 30 } as never,
      disclosure: { aiPresenterLabel: 'AI host' } as never,
    });
    expect(partial).toMatchObject({
      currency: 'EUR',
      timezone: DEFAULT_WORKSPACE_SETTINGS.timezone,
      retention: { ...DEFAULT_WORKSPACE_SETTINGS.retention, clicksDays: 30 },
      disclosure: { adLabelTemplate: 'Ad for {product}', aiPresenterLabel: 'AI host' },
      allowedImportHosts: [],
    });
    // The defaults themselves are never modified.
    expect(DEFAULT_WORKSPACE_SETTINGS.retention.clicksDays).toBe(400);
  });

  it('getOptionalCtx and getCtx resolve the session cookie, or send the visitor to /login', async () => {
    // No cookie.
    expect(await getOptionalCtx()).toBeNull();
    await expect(getCtx()).rejects.toMatchObject({ digest: 'NEXT_REDIRECT;replace;/login;307;' });

    // An unknown token.
    jar.values.set(SESSION_COOKIE, 'not-a-real-session-token');
    expect(await getOptionalCtx()).toBeNull();
    await expect(getCtx()).rejects.toMatchObject({ digest: expect.stringContaining('/login') });

    // A real session.
    const { ctx: owner, workspace, user } = await createTestWorkspace({ name: 'Signed in' });
    const session = await createSession(user.id);
    jar.values.set(SESSION_COOKIE, session.token);
    const ctx = await getCtx();
    expect(ctx.workspaceId).toBe(workspace.id);
    expect(ctx.actor).toEqual({ type: 'user', id: user.id, role: 'owner', name: user.name });
    expect((await getOptionalCtx())?.workspace.name).toBe('Signed in');

    // The role comes from the membership, not from the cookie.
    const viewer = await createTestMember(owner, 'viewer');
    jar.values.set(SESSION_COOKIE, (await createSession(viewer.user.id)).token);
    expect((await getCtx()).actor).toMatchObject({ id: viewer.user.id, role: 'viewer' });

    // A user who belongs to no workspace has no context.
    const { removeMember } = await import('@/server/core/auth');
    await removeMember(owner, viewer.user.id);
    expect(await getOptionalCtx()).toBeNull();
  });

  it('writes the session cookie HttpOnly, and clears it', async () => {
    const saved = { ...process.env };
    try {
      for (const key of ['APP_URL', 'REPLIT_DEPLOYMENT', 'REPLIT_DOMAINS', 'REPLIT_DEV_DOMAIN']) delete process.env[key];

      // Local development over http.
      await setSessionCookie('token-1');
      expect(jar.set.at(-1)).toMatchObject({
        name: 'studio_session',
        value: 'token-1',
        options: { httpOnly: true, secure: false, sameSite: 'lax', path: '/', partitioned: false },
      });
      expect(jar.set.at(-1)!.options.maxAge).toBeGreaterThan(30 * 24 * 60 * 60);

      // A published site over https.
      process.env.APP_URL = 'https://studio.example.test';
      await setSessionCookie('token-2');
      expect(jar.set.at(-1)!.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });

      // The Replit workspace preview shows the app inside a cross-site frame.
      delete process.env.APP_URL;
      process.env.REPLIT_DEV_DOMAIN = 'abc-00-xyz.spock.replit.dev';
      await setSessionCookie('token-3');
      expect(jar.set.at(-1)!.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'none', partitioned: true });

      // A published Replit deployment is a normal top-level site again.
      process.env.REPLIT_DEPLOYMENT = '1';
      process.env.REPLIT_DOMAINS = 'studio.replit.app';
      await setSessionCookie('token-4');
      expect(jar.set.at(-1)!.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', partitioned: false });

      await clearSessionCookie();
      expect(jar.deleted).toEqual(['studio_session']);
    } finally {
      process.env = saved;
    }
  });
});
