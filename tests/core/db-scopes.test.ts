import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem, withWorkspace } from '@/db/client';
import { products, users, workspaces } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS } from '@/db/types';
import { NestedScopeError } from '@/lib/errors';
import { hasRealPostgres, useTestDb } from '../helpers/db';

function suite(label: string, postgres: boolean) {
  describe(`database scopes (${label})`, () => {
    const db = useTestDb({ postgres });

    it('applies migrations and enables workspace policies', () => {
      expect(db.engine().rlsMode).toBe('role');
    });

    it('confines a workspace transaction to its own rows', async () => {
      await withSystem(async (tx) => {
        await tx.insert(workspaces).values([
          { id: 'ws_a', name: 'A', slug: 'a', settings: DEFAULT_WORKSPACE_SETTINGS },
          { id: 'ws_b', name: 'B', slug: 'b', settings: DEFAULT_WORKSPACE_SETTINGS },
        ]);
        await tx.insert(users).values({ id: 'usr_1', email: 'one@example.test', name: 'One', passwordHash: 'x' });
      });
      await withWorkspace('ws_a', (tx) =>
        tx.insert(products).values({ id: 'prod_a', workspaceId: 'ws_a', name: 'A product', slug: 'a', createdBy: 'usr_1' }),
      );
      await withWorkspace('ws_b', (tx) =>
        tx.insert(products).values({ id: 'prod_b', workspaceId: 'ws_b', name: 'B product', slug: 'b', createdBy: 'usr_1' }),
      );

      // An unfiltered query still only sees the current workspace.
      const seenByA = await withWorkspace('ws_a', (tx) => tx.select().from(products));
      expect(seenByA.map((p) => p.id)).toEqual(['prod_a']);

      // Asking for the other workspace's row by id finds nothing.
      const stolen = await withWorkspace('ws_a', (tx) => tx.select().from(products).where(eq(products.id, 'prod_b')));
      expect(stolen).toEqual([]);

      // Nor can it write into, update or delete from another workspace.
      await expect(
        withWorkspace('ws_a', (tx) =>
          tx.insert(products).values({ id: 'prod_x', workspaceId: 'ws_b', name: 'X', slug: 'x', createdBy: 'usr_1' }),
        ),
      ).rejects.toThrow();
      const updated = await withWorkspace('ws_a', (tx) =>
        tx.update(products).set({ name: 'hijacked' }).where(eq(products.id, 'prod_b')).returning(),
      );
      expect(updated).toEqual([]);

      // Workspaces themselves and identity tables are confined too.
      const visibleWorkspaces = await withWorkspace('ws_a', (tx) => tx.select().from(workspaces));
      expect(visibleWorkspaces.map((w) => w.id)).toEqual(['ws_a']);
      const visibleUsers = await withWorkspace('ws_a', (tx) => tx.select().from(users));
      expect(visibleUsers).toEqual([]); // usr_1 is not a member of ws_a

      // The system scope sees everything.
      const all = await withSystem((tx) => tx.select().from(products));
      expect(all.map((p) => p.id).sort()).toEqual(['prod_a', 'prod_b']);
    });

    it('reuses an open scope and refuses to nest different scopes', async () => {
      await withWorkspace('ws_a', async (outer) => {
        await withWorkspace('ws_a', async (inner) => {
          expect(inner).toBe(outer);
        });
        await expect(withWorkspace('ws_b', async () => 1)).rejects.toBeInstanceOf(NestedScopeError);
        await expect(withSystem(async () => 1)).rejects.toBeInstanceOf(NestedScopeError);
      });
      await withSystem(async () => {
        await expect(withWorkspace('ws_a', async () => 1)).rejects.toBeInstanceOf(NestedScopeError);
      });
    });

    it('rolls back the whole scope when the callback throws', async () => {
      await expect(
        withWorkspace('ws_a', async (tx) => {
          await tx.insert(products).values({ id: 'prod_tmp', workspaceId: 'ws_a', name: 'tmp', slug: 'tmp', createdBy: 'usr_1' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const rows = await withWorkspace('ws_a', (tx) => tx.select().from(products).where(eq(products.id, 'prod_tmp')));
      expect(rows).toEqual([]);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
