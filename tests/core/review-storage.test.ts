import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog } from '@/db/schema';
import { listActivity, logAccess } from '@/server/core/activity';
import { createAsset, deleteAsset, getAsset, readAsset, readPublicAsset, setAssetPublic } from '@/server/core/storage';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

/*
 * Storage and access-log cases that came out of an adversarial review.
 */

const samplePage = Buffer.from('PNG page 3 of the paid planner');

async function setup() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  return { ...ws, clock };
}

async function outcomeOf(run: () => Promise<unknown>): Promise<'allowed' | 'refused'> {
  try {
    await run();
    return 'allowed';
  } catch {
    return 'refused';
  }
}

function suite(label: string, postgres: boolean) {
  describe(`review: storage (${label})`, () => {
    useTestDb({ postgres });

    /*
     * Opening a file to the public is the owner's call, by either route: `setAssetPublic`, or
     * creating the file public in the first place. An editor or the `ai` actor must not be able
     * to put a page of the paid product in front of anonymous visitors (REQUIREMENTS E6:
     * "only approved samples can appear in public renders").
     */
    it('needs the owner to make a file public, also when the file is created public', async () => {
      const { ctx } = await setup();
      const editor = asRole(ctx, 'editor');
      const ai = { ...ctx, actor: { type: 'ai' as const, id: null, role: null, name: 'Studio AI' } };
      const page = { kind: 'sample_page' as const, label: 'Page 3', bytes: samplePage, mime: 'image/png' };

      // The documented route is closed to both ...
      const viaToggle = await createAsset(editor, page);
      expect(await outcomeOf(() => setAssetPublic(editor, viaToggle.id, true))).toBe('refused');
      expect(await outcomeOf(() => setAssetPublic(ai, viaToggle.id, true))).toBe('refused');

      // ... and so must be creating the file public in the first place.
      const byEditor = await createAsset(editor, { ...page, publicOk: true }).catch(() => null);
      const byAi = await createAsset(ai, { ...page, publicOk: true }).catch(() => null);
      const served = {
        editorUpload: byEditor ? (await readPublicAsset(byEditor.id)) !== null : false,
        aiUpload: byAi ? (await readPublicAsset(byAi.id)) !== null : false,
      };
      expect(served).toEqual({ editorUpload: false, aiUpload: false });
    });

    /*
     * Creating a file is a state change like deleting it or opening it to the public, and
     * leaves an entry in the activity trail (ARCHITECTURE 5).
     */
    it('records an upload in the activity trail', async () => {
      const { ctx } = await setup();
      const asset = await createAsset(ctx, {
        kind: 'source_file',
        label: 'Monday Map.pdf',
        bytes: samplePage,
        mime: 'application/pdf',
      });
      const trail = await listActivity(ctx, { subject: { type: 'asset', id: asset.id } });
      expect(trail).toHaveLength(1);
    });

    /*
     * `logAccess` promises "its own system transaction so a denial is kept even though the
     * caller then throws". Inside a `withSystem` scope (where a download or delivery route
     * resolves a token) it could only join that transaction and be rolled back with it, so it
     * must either keep the entry anyway or refuse to be called there.
     */
    it('keeps a logged denial when the surrounding system lookup fails', async () => {
      const { ctx, clock } = await setup();
      const resourceId = 'ast_review_denied';
      // A fix may either keep the entry or refuse to be called inside a scope; both are fine.
      let refusedToNest = false;
      await withSystem(async () => {
        try {
          await logAccess(
            {
              workspaceId: ctx.workspaceId,
              actorType: 'public',
              actorId: null,
              resourceType: 'asset',
              resourceId,
              action: 'download',
              decision: 'deny',
              reason: 'token_expired',
            },
            { now: clock.now() },
          );
        } catch {
          refusedToNest = true;
        }
        throw new Error('the link is refused');
      }).catch(() => undefined);

      const kept = await withSystem((tx) =>
        tx
          .select()
          .from(accessLog)
          .where(and(eq(accessLog.resourceType, 'asset'), eq(accessLog.resourceId, resourceId))),
      );
      expect({ refusedToNest, entriesKept: kept.length }).toSatisfy(
        (seen: { refusedToNest: boolean; entriesKept: number }) => seen.refusedToNest || seen.entriesKept === 1,
      );
    });

    /*
     * `deleteAsset` inside a larger `ctx.db` (which the context is designed to allow) that
     * later rolls back: the asset row comes back, so its bytes must still be there. Bytes kept
     * outside the database are only removed once the outermost transaction has committed.
     */
    it('does not destroy the bytes of an asset whose deletion is rolled back', async () => {
      const { ctx } = await setup();
      const asset = await createAsset(ctx, {
        kind: 'source_file',
        label: 'Monday Map.pdf',
        bytes: samplePage,
        mime: 'application/pdf',
      });

      await expect(
        ctx.db(async () => {
          await deleteAsset(ctx, asset.id);
          throw new Error('a later step of the same change failed');
        }),
      ).rejects.toThrow('a later step');

      // The record survived the rollback, so the file must still be readable.
      expect(await getAsset(ctx, asset.id)).not.toBeNull();
      const read = await readAsset(ctx, asset.id, { purpose: 'view' });
      expect(read.bytes.equals(samplePage)).toBe(true);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
