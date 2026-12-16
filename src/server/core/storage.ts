import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterCommit, currentScope, getEngine, withSystem, withWorkspace } from '@/db/client';
import { assets, blobs, rightsGrants } from '@/db/schema';
import { sha256Hex } from '@/lib/crypto';
import { env, type StorageDriverName } from '@/lib/env';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId, randomToken } from '@/lib/ids';
import { logAccess, logActivity } from './activity';
import { actorLabel, hasRole, requireRole, type Ctx } from './context';

export type Asset = typeof assets.$inferSelect;
export type AssetKind = Asset['kind'];

/** Largest object the storage layer accepts. Upload routes apply their own, smaller caps. */
export const MAX_OBJECT_BYTES = 256 * 1024 * 1024;

/** Kinds whose every read is written to the access log, not only the denied ones. */
const LOGGED_KINDS: readonly AssetKind[] = ['source_file', 'sample_doc', 'export'];

/* ───────────── object storage ─────────────
 * Private by construction: there is no URL for an object, only these functions, and every
 * key starts with the workspace that owns it.
 */

interface StorageDriver {
  id: StorageDriverName;
  /** True when the bytes live in the database, so a rollback undoes changes to them too. */
  transactional: boolean;
  put(workspaceId: string, key: string, bytes: Buffer, meta: { mime: string; sha256: string }): Promise<void>;
  get(workspaceId: string, key: string): Promise<Buffer | null>;
  delete(workspaceId: string, key: string): Promise<void>;
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Every driver call goes through this: the key must sit under the caller's workspace prefix. */
function assertOwnKey(workspaceId: string, key: string): void {
  const segments = key.split('/');
  const ok =
    Boolean(workspaceId) &&
    segments.length >= 3 &&
    segments[0] === workspaceId &&
    segments.every((segment) => SEGMENT.test(segment) && !segment.includes('..'));
  if (!ok) throw new ForbiddenError('That storage key does not belong to this workspace.');
}

const dbDriver: StorageDriver = {
  id: 'db',
  transactional: true,
  async put(workspaceId, key, bytes, meta) {
    assertOwnKey(workspaceId, key);
    await withWorkspace(workspaceId, (tx) =>
      tx
        .insert(blobs)
        .values({ key, workspaceId, content: bytes, byteSize: bytes.length, mime: meta.mime, sha256: meta.sha256 })
        .onConflictDoUpdate({
          target: blobs.key,
          set: { content: bytes, byteSize: bytes.length, mime: meta.mime, sha256: meta.sha256 },
          setWhere: eq(blobs.workspaceId, workspaceId),
        }),
    );
  },
  async get(workspaceId, key) {
    assertOwnKey(workspaceId, key);
    const rows = await withWorkspace(workspaceId, (tx) =>
      tx
        .select({ content: blobs.content })
        .from(blobs)
        .where(and(eq(blobs.key, key), eq(blobs.workspaceId, workspaceId)))
        .limit(1),
    );
    return rows[0]?.content ?? null;
  },
  async delete(workspaceId, key) {
    assertOwnKey(workspaceId, key);
    await withWorkspace(workspaceId, (tx) => tx.delete(blobs).where(and(eq(blobs.key, key), eq(blobs.workspaceId, workspaceId))));
  },
};

function fsPath(workspaceId: string, key: string): string {
  assertOwnKey(workspaceId, key);
  const root = path.resolve(env.storageDir);
  const file = path.resolve(root, ...key.split('/'));
  // Belt and braces on top of the segment check: never leave the workspace's own folder.
  if (!file.startsWith(path.join(root, workspaceId) + path.sep)) {
    throw new ForbiddenError('That storage key does not belong to this workspace.');
  }
  return file;
}

const fsDriver: StorageDriver = {
  id: 'fs',
  transactional: false,
  async put(workspaceId, key, bytes) {
    const file = fsPath(workspaceId, key);
    await mkdir(path.dirname(file), { recursive: true });
    // Write beside the target and rename, so a reader never sees half a file.
    const partial = `${file}.${randomToken(8)}.part`;
    await writeFile(partial, bytes, { mode: 0o600 });
    await rename(partial, file);
  },
  async get(workspaceId, key) {
    try {
      return await readFile(fsPath(workspaceId, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  async delete(workspaceId, key) {
    await rm(fsPath(workspaceId, key), { force: true });
  },
};

const memoryRef = globalThis as unknown as { __studioMemoryStorage?: Map<string, Buffer> };
function memoryStore(): Map<string, Buffer> {
  return (memoryRef.__studioMemoryStorage ??= new Map());
}

const memoryDriver: StorageDriver = {
  id: 'memory',
  transactional: false,
  async put(workspaceId, key, bytes) {
    assertOwnKey(workspaceId, key);
    memoryStore().set(key, Buffer.from(bytes));
  },
  async get(workspaceId, key) {
    assertOwnKey(workspaceId, key);
    const hit = memoryStore().get(key);
    return hit ? Buffer.from(hit) : null;
  },
  async delete(workspaceId, key) {
    assertOwnKey(workspaceId, key);
    memoryStore().delete(key);
  },
};

/** Empty the in-memory driver (tests). */
export function resetMemoryStorage(): void {
  memoryStore().clear();
}

/** `STORAGE_DRIVER`, else `db` with Postgres and `fs` with the embedded database. */
export async function storageDriverName(): Promise<StorageDriverName> {
  return env.storageDriver ?? ((await getEngine()).kind === 'postgres' ? 'db' : 'fs');
}

async function driver(): Promise<StorageDriver> {
  const name = await storageDriverName();
  return name === 'db' ? dbDriver : name === 'fs' ? fsDriver : memoryDriver;
}

/** Key of an asset's bytes: `${workspaceId}/<kind>/<id>`. */
export function assetKey(workspaceId: string, kind: string, id: string): string {
  return `${workspaceId}/${kind}/${id}`;
}

export interface StoredObject {
  key: string;
  byteSize: number;
  sha256: string;
}

/** Store bytes under a key of this workspace. Computes the size and sha256 it returns. */
export async function putObject(
  workspaceId: string,
  key: string,
  bytes: Uint8Array,
  opts: { mime: string },
): Promise<StoredObject> {
  assertOwnKey(workspaceId, key);
  if (bytes.length === 0) throw new ValidationError('The file is empty.');
  if (bytes.length > MAX_OBJECT_BYTES) throw new ValidationError('The file is too large to store.');
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sha256 = sha256Hex(buffer);
  await (await driver()).put(workspaceId, key, buffer, { mime: opts.mime, sha256 });
  return { key, byteSize: buffer.length, sha256 };
}

export async function getObject(workspaceId: string, key: string): Promise<Buffer | null> {
  assertOwnKey(workspaceId, key);
  return (await driver()).get(workspaceId, key);
}

export async function deleteObject(workspaceId: string, key: string): Promise<void> {
  assertOwnKey(workspaceId, key);
  await (await driver()).delete(workspaceId, key);
}

/* ───────────── assets ───────────── */

export interface NewAsset {
  kind: AssetKind;
  label: string;
  bytes: Uint8Array;
  mime: string;
  productId?: string | null;
  /**
   * May appear in public renders and pages. Never allowed for a product file, and the owner's
   * call exactly as in `setAssetPublic`: an editor or the AI creates files private.
   */
  publicOk?: boolean;
  rightsGrantId?: string | null;
  sourceVersionId?: string | null;
  pageNo?: number | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  meta?: Record<string, unknown>;
}

/** Opening a file to public renders and pages is the owner's call (REQUIREMENTS E6). */
const PUBLISH_ROLE = 'owner';

function assertMayBePublic(kind: AssetKind): void {
  if (kind === 'source_file') {
    throw new ValidationError('A product file stays private. Publish an approved sample of it instead.');
  }
}

/**
 * Store a file and record it as an asset of this workspace. Private unless `publicOk`, which
 * needs the same authority as opening an existing file to the public.
 */
export async function createAsset(ctx: Ctx, input: NewAsset): Promise<Asset> {
  requireRole(ctx, input.publicOk ? PUBLISH_ROLE : 'editor');
  if (!input.mime) throw new ValidationError('The file type is missing.');
  if (input.publicOk) assertMayBePublic(input.kind);

  const id = newId('asset');
  const key = assetKey(ctx.workspaceId, input.kind, id);
  const stored = await putObject(ctx.workspaceId, key, input.bytes, { mime: input.mime });
  try {
    return await ctx.db(async (tx) => {
      const [asset] = await tx
        .insert(assets)
        .values({
          id,
          workspaceId: ctx.workspaceId,
          productId: input.productId ?? null,
          kind: input.kind,
          label: input.label,
          storageKey: key,
          mime: input.mime,
          byteSize: stored.byteSize,
          sha256: stored.sha256,
          width: input.width ?? null,
          height: input.height ?? null,
          durationMs: input.durationMs ?? null,
          publicOk: input.publicOk ?? false,
          rightsGrantId: input.rightsGrantId ?? null,
          sourceVersionId: input.sourceVersionId ?? null,
          pageNo: input.pageNo ?? null,
          meta: input.meta ?? {},
          createdBy: actorLabel(ctx),
          createdAt: ctx.now(),
        })
        .returning();
      await logActivity(ctx, {
        workflow: 'security',
        action: 'asset.created',
        subjectType: 'asset',
        subjectId: id,
        summary: `Stored "${input.label || input.kind}"${input.publicOk ? ', approved for public use' : ''}.`,
        detail: { kind: input.kind, sha256: stored.sha256, byteSize: stored.byteSize, publicOk: input.publicOk ?? false },
        productId: input.productId ?? null,
      });
      return asset!;
    });
  } catch (error) {
    // Do not leave bytes behind that no asset row points at.
    await deleteObject(ctx.workspaceId, key).catch(() => undefined);
    throw error;
  }
}

/** Asset record of this workspace, without its bytes. */
export async function getAsset(ctx: Ctx, assetId: string): Promise<Asset | null> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(assets)
      .where(and(eq(assets.id, assetId), eq(assets.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return rows[0] ?? null;
}

function assertOutsideScope(what: string): void {
  if (currentScope()) {
    throw new Error(`${what} must be called outside ctx.db: it records its decision in a transaction of its own.`);
  }
}

/**
 * Decide whether this context may use an asset, and record the decision (REQUIREMENTS F6).
 *
 * The asset is looked up across workspaces first, so a request from another workspace is
 * recognised as such: it is denied, logged and refused with ForbiddenError, instead of looking
 * like a missing file. Use this before issuing a download link; `readAsset` calls it itself.
 * Must be called outside `ctx.db`.
 */
export async function authorizeAsset(ctx: Ctx, assetId: string, opts: { purpose: string }): Promise<Asset> {
  assertOutsideScope('authorizeAsset');
  const found = await withSystem((tx) => tx.select().from(assets).where(eq(assets.id, assetId)).limit(1));
  const asset = found[0];
  if (!asset) throw new NotFoundError('File');

  const decision = {
    workspaceId: ctx.workspaceId,
    actorType: ctx.actor.type,
    actorId: ctx.actor.id,
    resourceType: 'asset',
    resourceId: asset.id,
    action: opts.purpose,
  };
  const at = { now: ctx.now() };

  if (asset.workspaceId !== ctx.workspaceId) {
    await logAccess({ ...decision, decision: 'deny', reason: 'cross_workspace' }, at);
    throw new ForbiddenError('That file belongs to another workspace.');
  }
  // Anonymous visitors only ever get what was approved for the public.
  const permitted = ctx.actor.type === 'public' ? asset.publicOk : hasRole(ctx, 'viewer');
  if (!permitted) {
    await logAccess({ ...decision, decision: 'deny', reason: ctx.actor.type === 'public' ? 'not_public' : 'no_role' }, at);
    throw new ForbiddenError('You do not have access to that file.');
  }
  if (LOGGED_KINDS.includes(asset.kind)) {
    await logAccess({ ...decision, decision: 'allow', reason: 'same_workspace' }, at);
  }
  return asset;
}

/** Authorize, then load the bytes. Must be called outside `ctx.db`. */
export async function readAsset(ctx: Ctx, assetId: string, opts: { purpose: string }): Promise<{ asset: Asset; bytes: Buffer }> {
  const asset = await authorizeAsset(ctx, assetId, opts);
  const bytes = await getObject(asset.workspaceId, asset.storageKey);
  if (!bytes) throw new NotFoundError('Stored file');
  return { asset, bytes };
}

/**
 * Bytes of an asset approved for the public (`publicOk`), for anonymous routes. Anything else,
 * including an unknown id, is null. A request for a private asset is logged as denied.
 * A sample page whose rights grant is no longer active, or has passed its expiry date, is
 * refused too, even before the retention sweep has withdrawn it. `now` defaults to the wall
 * clock (public routes have no workspace clock). Must be called outside any database scope.
 */
export async function readPublicAsset(assetId: string, opts: { now?: Date } = {}): Promise<{ asset: Asset; bytes: Buffer } | null> {
  assertOutsideScope('readPublicAsset');
  const found = await withSystem(async (tx) => {
    const [asset] = await tx.select().from(assets).where(eq(assets.id, assetId)).limit(1);
    if (!asset || asset.kind !== 'sample_page' || !asset.rightsGrantId) return { asset, grant: undefined };
    const [grant] = await tx
      .select({ status: rightsGrants.status, expiresAt: rightsGrants.expiresAt })
      .from(rightsGrants)
      .where(and(eq(rightsGrants.id, asset.rightsGrantId), eq(rightsGrants.workspaceId, asset.workspaceId)))
      .limit(1);
    return { asset, grant: grant ?? null };
  });
  const asset = found.asset;
  if (!asset) return null;
  const now = opts.now ?? new Date();
  const lapsed =
    found.grant !== undefined &&
    (found.grant === null || found.grant.status !== 'active' || (found.grant.expiresAt !== null && found.grant.expiresAt.getTime() <= now.getTime()));
  if (!asset.publicOk || lapsed) {
    await logAccess({
      workspaceId: null,
      actorType: 'public',
      actorId: null,
      resourceType: 'asset',
      resourceId: asset.id,
      action: 'public_read',
      decision: 'deny',
      reason: asset.publicOk ? 'rights_lapsed' : 'not_public',
    }, { now });
    return null;
  }
  const bytes = await getObject(asset.workspaceId, asset.storageKey);
  return bytes ? { asset, bytes } : null;
}

/**
 * Open an asset to public renders and pages, or close it again. Opening is the owner's call
 * (system work acting on an owner's approval passes too); anyone who can edit may close.
 */
export async function setAssetPublic(ctx: Ctx, assetId: string, publicOk: boolean): Promise<Asset> {
  requireRole(ctx, publicOk ? PUBLISH_ROLE : 'editor');
  return ctx.db(async (tx) => {
    const mine = and(eq(assets.id, assetId), eq(assets.workspaceId, ctx.workspaceId));
    const [before] = await tx.select().from(assets).where(mine).limit(1).for('update');
    if (!before) throw new NotFoundError('File');
    if (publicOk) assertMayBePublic(before.kind);
    if (before.publicOk === publicOk) return before;

    const [after] = await tx.update(assets).set({ publicOk }).where(mine).returning();
    await logActivity(ctx, {
      workflow: 'security',
      action: publicOk ? 'asset.made_public' : 'asset.made_private',
      subjectType: 'asset',
      subjectId: before.id,
      summary: publicOk
        ? `Approved "${before.label || before.kind}" for public use.`
        : `Withdrew "${before.label || before.kind}" from public use.`,
      detail: { kind: before.kind },
      productId: before.productId,
    });
    return after!;
  });
}

/**
 * Remove an asset and its bytes. Returns false when it did not exist.
 *
 * May be called inside a larger `ctx.db`. Bytes outside the database cannot be brought back by
 * a rollback, so they are removed only once the outermost transaction has committed; if it
 * rolls back, the asset and its file are both still there.
 */
export async function deleteAsset(ctx: Ctx, assetId: string): Promise<boolean> {
  requireRole(ctx, 'editor');
  const store = await driver();
  return ctx.db(async (tx) => {
    const [row] = await tx
      .delete(assets)
      .where(and(eq(assets.id, assetId), eq(assets.workspaceId, ctx.workspaceId)))
      .returning();
    if (!row) return false;
    await logActivity(ctx, {
      workflow: 'security',
      action: 'asset.deleted',
      subjectType: 'asset',
      subjectId: row.id,
      summary: `Deleted "${row.label || row.kind}".`,
      detail: { kind: row.kind, sha256: row.sha256 },
      productId: row.productId,
    });
    if (store.transactional) await deleteObject(ctx.workspaceId, row.storageKey);
    else await afterCommit(() => deleteObject(ctx.workspaceId, row.storageKey));
    return true;
  });
}
