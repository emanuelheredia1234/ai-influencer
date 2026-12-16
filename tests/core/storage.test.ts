import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog, blobs } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { listAccessLog, listActivity } from '@/server/core/activity';
import {
  assetKey,
  authorizeAsset,
  createAsset,
  deleteAsset,
  deleteObject,
  getAsset,
  getObject,
  putObject,
  readAsset,
  readPublicAsset,
  setAssetPublic,
  storageDriverName,
} from '@/server/core/storage';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asPublic, asRole, asSystem, createTestWorkspace, fixedClock } from '../helpers/factories';

const pdf = Buffer.from('%PDF-1.7 Monday Map, edition 2: the full six-page paid planner');
const samplePage = Buffer.from('PNG page 4 preview');

async function setup() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  return { ...ws, clock };
}

async function accessRows(resourceId: string) {
  return withSystem((tx) =>
    tx
      .select()
      .from(accessLog)
      .where(and(eq(accessLog.resourceType, 'asset'), eq(accessLog.resourceId, resourceId))),
  );
}

function suite(label: string, postgres: boolean) {
  describe(`storage (${label})`, () => {
    useTestDb({ postgres });
    const restore = { driver: process.env.STORAGE_DRIVER, dir: process.env.STORAGE_DIR };
    afterEach(() => {
      process.env.STORAGE_DRIVER = restore.driver;
      if (restore.dir === undefined) delete process.env.STORAGE_DIR;
      else process.env.STORAGE_DIR = restore.dir;
    });

    it('stores a file privately under the workspace prefix with its hash and size', async () => {
      const { ctx, user } = await setup();
      const asset = await createAsset(ctx, {
        kind: 'source_file',
        label: 'Monday Map.pdf',
        bytes: pdf,
        mime: 'application/pdf',
        productId: 'prod_1',
        pageNo: null,
        meta: { edition: 2 },
      });
      expect(asset).toMatchObject({
        kind: 'source_file',
        label: 'Monday Map.pdf',
        mime: 'application/pdf',
        byteSize: pdf.length,
        sha256: sha256Hex(pdf),
        publicOk: false,
        productId: 'prod_1',
        createdBy: user.id,
        meta: { edition: 2 },
      });
      expect(asset.storageKey).toBe(`${ctx.workspaceId}/source_file/${asset.id}`);
      expect(asset.storageKey).toBe(assetKey(ctx.workspaceId, 'source_file', asset.id));
      expect(asset.createdAt.toISOString()).toBe('2026-12-10T18:00:00.000Z');

      const read = await readAsset(ctx, asset.id, { purpose: 'parse' });
      expect(read.bytes.equals(pdf)).toBe(true);
      expect(read.asset.id).toBe(asset.id);
      expect((await getAsset(ctx, asset.id))?.sha256).toBe(sha256Hex(pdf));
      // A Uint8Array view works as well as a Buffer.
      const view = new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
      const fromView = await createAsset(ctx, { kind: 'sample_doc', label: 'copy', bytes: view, mime: 'application/pdf' });
      expect(fromView.sha256).toBe(sha256Hex(pdf));

      await expect(
        createAsset(asRole(ctx, 'viewer'), { kind: 'photo', label: 'x', bytes: pdf, mime: 'image/png' }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        createAsset(ctx, { kind: 'photo', label: 'empty', bytes: Buffer.alloc(0), mime: 'image/png' }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(createAsset(ctx, { kind: 'photo', label: 'no type', bytes: pdf, mime: '' })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });

    it('F6: another workspace requesting the PDF is denied, gets no download link, and the decision is logged', async () => {
      const seller = await setup();
      const intruder = await setup();
      const asset = await createAsset(seller.ctx, {
        kind: 'source_file',
        label: 'Monday Map.pdf',
        bytes: pdf,
        mime: 'application/pdf',
      });

      // Deny the read.
      await expect(readAsset(intruder.ctx, asset.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);
      // Refuse to issue a download link (the check a link issuer runs first).
      await expect(authorizeAsset(intruder.ctx, asset.id, { purpose: 'issue_download_link' })).rejects.toMatchObject({
        code: 'forbidden',
        status: 403,
      });
      // System work in the wrong workspace is refused the same way.
      await expect(readAsset(asSystem(intruder.ctx), asset.id, { purpose: 'render' })).rejects.toBeInstanceOf(ForbiddenError);

      // Log the access decision: the denials are on record although every call threw.
      const rows = await accessRows(asset.id);
      const denials = rows.filter((r) => r.decision === 'deny');
      expect(denials).toHaveLength(3);
      expect(denials.find((r) => r.action === 'download')).toMatchObject({
        workspaceId: intruder.ctx.workspaceId,
        actorType: 'user',
        actorId: intruder.user.id,
        resourceType: 'asset',
        resourceId: asset.id,
        decision: 'deny',
        reason: 'cross_workspace',
      });
      expect(denials.map((r) => r.action).sort()).toEqual(['download', 'issue_download_link', 'render']);
      expect(denials.every((r) => r.createdAt.toISOString() === '2026-12-10T18:00:00.000Z')).toBe(true);
      expect(await listAccessLog(intruder.ctx, { decision: 'deny' })).toHaveLength(3);

      // The intruder cannot find the record or the bytes any other way either.
      expect(await getAsset(intruder.ctx, asset.id)).toBeNull();
      await expect(getObject(intruder.ctx.workspaceId, asset.storageKey)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(setAssetPublic(intruder.ctx, asset.id, true)).rejects.toBeInstanceOf(NotFoundError);
      expect(await deleteAsset(intruder.ctx, asset.id)).toBe(false);
      expect(await readPublicAsset(asset.id)).toBeNull();

      // The owner still reads it, and that read is on record too.
      const mine = await readAsset(seller.ctx, asset.id, { purpose: 'download' });
      expect(mine.bytes.equals(pdf)).toBe(true);
      expect(await listAccessLog(seller.ctx)).toMatchObject([
        { decision: 'allow', action: 'download', reason: 'same_workspace', resourceId: asset.id },
      ]);

      // A file that does not exist is "not found", not "forbidden".
      await expect(readAsset(intruder.ctx, 'ast_does_not_exist', { purpose: 'download' })).rejects.toBeInstanceOf(NotFoundError);
    });

    it('logs every read of product files, samples and exports, but not of ordinary media', async () => {
      const { ctx } = await setup();
      const logged = [];
      for (const kind of ['source_file', 'sample_doc', 'export'] as const) {
        logged.push(await createAsset(ctx, { kind, label: kind, bytes: pdf, mime: 'application/octet-stream' }));
      }
      const thumbnail = await createAsset(ctx, { kind: 'thumbnail', label: 'thumb', bytes: samplePage, mime: 'image/png' });
      for (const asset of [...logged, thumbnail]) await readAsset(ctx, asset.id, { purpose: 'view' });

      for (const asset of logged) expect(await accessRows(asset.id)).toMatchObject([{ decision: 'allow', action: 'view' }]);
      expect(await accessRows(thumbnail.id)).toEqual([]);
      await expect(listAccessLog(asRole(ctx, 'viewer'))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('serves only approved assets to the public', async () => {
      const { ctx } = await setup();
      const paid = await createAsset(ctx, { kind: 'source_file', label: 'Monday Map.pdf', bytes: pdf, mime: 'application/pdf' });
      const sample = await createAsset(ctx, {
        kind: 'sample_page',
        label: 'Page 4',
        bytes: samplePage,
        mime: 'image/png',
        pageNo: 4,
      });

      // Private by default.
      expect(await readPublicAsset(sample.id)).toBeNull();
      expect(await readPublicAsset(paid.id)).toBeNull();
      expect(await readPublicAsset('ast_unknown')).toBeNull();
      expect(
        (await accessRows(sample.id)).filter((r) => r.decision === 'deny' && r.reason === 'not_public' && r.workspaceId === null),
      ).toHaveLength(1);
      await expect(readAsset(asPublic(ctx), sample.id, { purpose: 'view' })).rejects.toBeInstanceOf(ForbiddenError);

      // Opening an asset to the public is the owner's decision.
      await expect(setAssetPublic(asRole(ctx, 'editor'), sample.id, true)).rejects.toBeInstanceOf(ForbiddenError);
      const approved = await setAssetPublic(ctx, sample.id, true);
      expect(approved.publicOk).toBe(true);
      const served = await readPublicAsset(sample.id);
      expect(served?.bytes.equals(samplePage)).toBe(true);
      expect(served?.asset).toMatchObject({ id: sample.id, mime: 'image/png', pageNo: 4 });
      expect((await readAsset(asPublic(ctx), sample.id, { purpose: 'view' })).bytes.equals(samplePage)).toBe(true);

      // The paid file can never be made public, by anyone, in any way.
      await expect(setAssetPublic(ctx, paid.id, true)).rejects.toBeInstanceOf(ValidationError);
      await expect(setAssetPublic(asSystem(ctx), paid.id, true)).rejects.toBeInstanceOf(ValidationError);
      await expect(
        createAsset(ctx, { kind: 'source_file', label: 'leak', bytes: pdf, mime: 'application/pdf', publicOk: true }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(readAsset(asPublic(ctx), paid.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);
      expect(await readPublicAsset(paid.id)).toBeNull();

      // An editor may withdraw it again.
      expect((await setAssetPublic(asRole(ctx, 'editor'), sample.id, false)).publicOk).toBe(false);
      expect(await readPublicAsset(sample.id)).toBeNull();
      const trail = await listActivity(ctx, { subject: { type: 'asset', id: sample.id } });
      expect(trail.map((a) => a.action)).toEqual(['asset.made_private', 'asset.made_public', 'asset.created']);
      // Assets created public by system work (a finished render) are served at once.
      const render = await createAsset(asSystem(ctx), {
        kind: 'render',
        label: 'B03',
        bytes: samplePage,
        mime: 'video/mp4',
        publicOk: true,
      });
      expect((await readPublicAsset(render.id))?.asset.id).toBe(render.id);
    });

    it('re-checks the workspace prefix on every object call', async () => {
      const a = await setup();
      const b = await setup();
      const keyOfB = `${b.ctx.workspaceId}/photo/ast_x`;
      await putObject(b.ctx.workspaceId, keyOfB, samplePage, { mime: 'image/png' });

      await expect(getObject(a.ctx.workspaceId, keyOfB)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(putObject(a.ctx.workspaceId, keyOfB, pdf, { mime: 'image/png' })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(deleteObject(a.ctx.workspaceId, keyOfB)).rejects.toBeInstanceOf(ForbiddenError);
      for (const key of [
        `${a.ctx.workspaceId}/../${b.ctx.workspaceId}/photo/ast_x`,
        `${a.ctx.workspaceId}/photo/../../${b.ctx.workspaceId}/photo/ast_x`,
        `/${a.ctx.workspaceId}/photo/ast_x`,
        `${a.ctx.workspaceId}/photo`,
        `${a.ctx.workspaceId}//ast_x`,
        `${a.ctx.workspaceId}\\photo\\ast_x`,
        `${a.ctx.workspaceId}x/photo/ast_x`,
        '',
      ]) {
        await expect(getObject(a.ctx.workspaceId, key)).rejects.toBeInstanceOf(ForbiddenError);
      }
      await expect(getObject('', keyOfB)).rejects.toBeInstanceOf(ForbiddenError);
      expect((await getObject(b.ctx.workspaceId, keyOfB))?.equals(samplePage)).toBe(true);
      expect(await getObject(b.ctx.workspaceId, `${b.ctx.workspaceId}/photo/ast_missing`)).toBeNull();
    });

    it('deletes the record and the bytes together', async () => {
      const { ctx } = await setup();
      const asset = await createAsset(ctx, { kind: 'photo', label: 'Desk', bytes: samplePage, mime: 'image/png' });
      await expect(deleteAsset(asRole(ctx, 'viewer'), asset.id)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await deleteAsset(ctx, asset.id)).toBe(true);
      expect(await getAsset(ctx, asset.id)).toBeNull();
      expect(await getObject(ctx.workspaceId, asset.storageKey)).toBeNull();
      await expect(readAsset(ctx, asset.id, { purpose: 'view' })).rejects.toBeInstanceOf(NotFoundError);
      expect(await deleteAsset(ctx, asset.id)).toBe(false);
    });

    it('must be read outside a database scope, where its decision can be recorded', async () => {
      const { ctx } = await setup();
      const asset = await createAsset(ctx, { kind: 'source_file', label: 'f', bytes: pdf, mime: 'application/pdf' });
      await expect(ctx.db(() => readAsset(ctx, asset.id, { purpose: 'parse' }))).rejects.toThrow('outside ctx.db');
      await expect(withSystem(() => readPublicAsset(asset.id))).rejects.toThrow('outside ctx.db');
      // Creating inside a scope is fine and joins it.
      const inside = await ctx.db(() =>
        createAsset(ctx, { kind: 'photo', label: 'in scope', bytes: samplePage, mime: 'image/png' }),
      );
      expect((await readAsset(ctx, inside.id, { purpose: 'view' })).bytes.equals(samplePage)).toBe(true);
    });

    it('chooses the driver from STORAGE_DRIVER, else by database engine', async () => {
      expect(await storageDriverName()).toBe('memory');
      delete process.env.STORAGE_DRIVER;
      expect(await storageDriverName()).toBe(postgres ? 'db' : 'fs');
      process.env.STORAGE_DRIVER = 'fs';
      expect(await storageDriverName()).toBe('fs');
      process.env.STORAGE_DRIVER = 'nonsense';
      expect(await storageDriverName()).toBe(postgres ? 'db' : 'fs');
    });

    it('db driver: keeps bytes in the blobs table, confined to the workspace', async () => {
      process.env.STORAGE_DRIVER = 'db';
      const a = await setup();
      const b = await setup();
      const asset = await createAsset(a.ctx, {
        kind: 'source_file',
        label: 'Monday Map.pdf',
        bytes: pdf,
        mime: 'application/pdf',
      });

      const [blob] = await withSystem((tx) => tx.select().from(blobs).where(eq(blobs.key, asset.storageKey)));
      expect(blob).toMatchObject({
        workspaceId: a.ctx.workspaceId,
        byteSize: pdf.length,
        sha256: sha256Hex(pdf),
        mime: 'application/pdf',
      });
      expect(blob!.content.equals(pdf)).toBe(true);
      expect((await readAsset(a.ctx, asset.id, { purpose: 'download' })).bytes.equals(pdf)).toBe(true);

      // Binary content survives untouched.
      const binary = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
      const bin = await createAsset(a.ctx, { kind: 'clip', label: 'bytes', bytes: binary, mime: 'application/octet-stream' });
      expect((await readAsset(a.ctx, bin.id, { purpose: 'view' })).bytes.equals(binary)).toBe(true);

      // Row-level policy: the other workspace sees no blob, whatever key it asks for.
      const seen = await b.ctx.db((tx) => tx.select({ key: blobs.key }).from(blobs));
      expect(seen).toEqual([]);
      await expect(readAsset(b.ctx, asset.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);

      // An asset row that fails to insert leaves no bytes behind.
      await expect(
        createAsset(a.ctx, { kind: 'photo', label: 'x', bytes: pdf, mime: 'image/png', pageNo: 1.5 }),
      ).rejects.toThrow();
      const blobsOfA = await withSystem((tx) =>
        tx.select({ key: blobs.key }).from(blobs).where(eq(blobs.workspaceId, a.ctx.workspaceId)),
      );
      expect(blobsOfA.map((r) => r.key).sort()).toEqual([asset.storageKey, bin.storageKey].sort());

      expect(await deleteAsset(a.ctx, asset.id)).toBe(true);
      expect(await withSystem((tx) => tx.select({ key: blobs.key }).from(blobs).where(eq(blobs.key, asset.storageKey)))).toEqual(
        [],
      );
    });

    it('fs driver: writes under STORAGE_DIR/<workspace>/ and nowhere else', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'studio-storage-'));
      try {
        process.env.STORAGE_DRIVER = 'fs';
        process.env.STORAGE_DIR = dir;
        const { ctx } = await setup();
        const asset = await createAsset(ctx, {
          kind: 'source_file',
          label: 'Monday Map.pdf',
          bytes: pdf,
          mime: 'application/pdf',
        });

        expect(await readdir(dir)).toEqual([ctx.workspaceId]);
        expect(await readdir(path.join(dir, ctx.workspaceId, 'source_file'))).toEqual([asset.id]);
        expect((await readAsset(ctx, asset.id, { purpose: 'download' })).bytes.equals(pdf)).toBe(true);
        expect(await getObject(ctx.workspaceId, `${ctx.workspaceId}/source_file/ast_missing`)).toBeNull();

        const other = await setup();
        await expect(readAsset(other.ctx, asset.id, { purpose: 'download' })).rejects.toBeInstanceOf(ForbiddenError);
        await expect(getObject(other.ctx.workspaceId, asset.storageKey)).rejects.toBeInstanceOf(ForbiddenError);

        expect(await deleteAsset(ctx, asset.id)).toBe(true);
        expect(await readdir(path.join(dir, ctx.workspaceId, 'source_file'))).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('removes the bytes of a deleted asset once the surrounding change has committed', async () => {
      const { ctx } = await setup();
      const asset = await createAsset(ctx, { kind: 'export', label: 'Package.zip', bytes: pdf, mime: 'application/zip' });

      await ctx.db(async () => {
        expect(await deleteAsset(ctx, asset.id)).toBe(true);
        // Not durable yet: a later step of this change could still fail and bring the row back.
        expect(await getObject(ctx.workspaceId, asset.storageKey)).not.toBeNull();
      });
      expect(await getAsset(ctx, asset.id)).toBeNull();
      expect(await getObject(ctx.workspaceId, asset.storageKey)).toBeNull();
      expect(await deleteAsset(ctx, asset.id)).toBe(false);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
