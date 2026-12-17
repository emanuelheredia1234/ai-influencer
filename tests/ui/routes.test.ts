import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOTTOM_BAR_ITEMS, MORE_ITEMS, NAV_ITEMS, isActivePath } from '@/app/(studio)/app/_shell/nav-items';
import { ICON_NAMES } from '@/ui';

const appDir = path.resolve(import.meta.dirname, '../../src/app');
const consoleDir = path.join(appDir, '(studio)/app');

function pageFor(route: string): string {
  // "/app/products/[id]" → src/app/(studio)/app/products/[id]/page.tsx
  return path.join(consoleDir, route.replace(/^\/app\/?/, ''), 'page.tsx');
}

describe('console navigation', () => {
  it('lists the fifteen destinations of ARCHITECTURE §15, in order', () => {
    expect(NAV_ITEMS.map((item) => item.label)).toEqual([
      'Home',
      'Products',
      'Campaigns',
      'Presenters',
      'Publish',
      'Links',
      'Pages',
      'Experiments',
      'Orders',
      'Revenue',
      'Budget',
      'Portfolio',
      'Ideas',
      'Activity',
      'Settings',
    ]);
  });

  it('puts Home, Campaigns, Publish and Revenue on the bottom bar and the rest under More', () => {
    expect(BOTTOM_BAR_ITEMS.map((item) => item.label)).toEqual(['Home', 'Campaigns', 'Publish', 'Revenue']);
    expect(MORE_ITEMS).toHaveLength(11);
    expect([...BOTTOM_BAR_ITEMS, ...MORE_ITEMS].map((item) => item.href).sort()).toEqual(NAV_ITEMS.map((item) => item.href).sort());
  });

  it('uses icons that exist', () => {
    for (const item of NAV_ITEMS) expect(ICON_NAMES, item.label).toContain(item.icon);
  });

  it('has a page behind every navigation item', () => {
    for (const item of NAV_ITEMS) expect(existsSync(pageFor(item.href)), item.href).toBe(true);
  });

  it('marks Home only on Home and the others on their sub-pages too', () => {
    expect(isActivePath('/app', '/app')).toBe(true);
    expect(isActivePath('/app/products', '/app')).toBe(false);
    expect(isActivePath('/app/products', '/app/products')).toBe(true);
    expect(isActivePath('/app/products/prod_1/claims', '/app/products')).toBe(true);
    expect(isActivePath('/app/pages', '/app/page')).toBe(false);
    expect(isActivePath('/app/publish/accounts', '/app/publish')).toBe(true);
  });
});

describe('console routes', () => {
  // Every console route named in docs/ARCHITECTURE.md §8 and §15.
  const routes = [
    '/app',
    '/app/activity',
    '/app/settings',
    '/app/settings/members',
    '/app/settings/connections',
    '/app/products',
    '/app/products/new',
    '/app/products/[id]',
    '/app/campaigns',
    '/app/campaigns/new',
    '/app/campaigns/[id]',
    '/app/presenters',
    '/app/presenters/[id]',
    '/app/publish',
    '/app/publish/accounts',
    '/app/publish/[id]',
    '/app/links',
    '/app/pages',
    '/app/experiments',
    '/app/orders',
    '/app/orders/[id]',
    '/app/revenue',
    '/app/budget',
    '/app/portfolio',
    '/app/ideas',
  ];

  it('each have a page (domains replace the placeholders; the routes stay)', () => {
    for (const route of routes) expect(existsSync(pageFor(route)), route).toBe(true);
  });

  it('have the shell files a console needs', () => {
    for (const name of ['layout.tsx', 'loading.tsx', 'error.tsx', 'not-found.tsx', '_lib/ctx.ts']) {
      expect(existsSync(path.join(consoleDir, name)), name).toBe(true);
    }
    for (const name of ['layout.tsx', 'not-found.tsx', 'error.tsx', 'global-error.tsx', 'icon.svg', 'globals.css', 'api/health/route.ts']) {
      expect(existsSync(path.join(appDir, name)), name).toBe(true);
    }
    // The front door (`/`) is the public landing page, in a route group of its own so its social card applies to `/` only.
    expect(existsSync(path.join(appDir, '(marketing)/page.tsx')), '(marketing)/page.tsx').toBe(true);
    expect(existsSync(path.join(appDir, 'page.tsx')), 'one page for /').toBe(false);
    for (const name of ['(auth)/login/page.tsx', '(auth)/register/page.tsx', '(auth)/invite/[token]/page.tsx']) {
      expect(existsSync(path.join(appDir, name)), name).toBe(true);
    }
  });

  it('error boundaries are client components with a retry', () => {
    for (const name of ['error.tsx', 'global-error.tsx', '(studio)/app/error.tsx']) {
      const source = readFileSync(path.join(appDir, name), 'utf8');
      expect(source.startsWith("'use client';"), name).toBe(true);
      expect(source, name).toContain('retry()');
    }
  });
});

describe('startup hook', () => {
  const source = readFileSync(path.resolve(appDir, '../instrumentation.ts'), 'utf8');

  it('has no static import, so the Edge build of the file stays clean', () => {
    expect(source).not.toMatch(/^import /m);
  });

  it('boots only in the Node.js runtime and never during a build', () => {
    expect(source).toContain("process.env.NEXT_RUNTIME !== 'nodejs'");
    expect(source).toContain("process.env.NEXT_PHASE === 'phase-production-build'");
    expect(source).toContain("await import('@/server/boot')");
  });
});
