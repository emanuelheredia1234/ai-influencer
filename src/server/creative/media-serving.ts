/**
 * Media streaming for the console (REQUIREMENTS F6, release 02 "an approved export opens on a
 * phone"). Owners and editors stream renders, captions and thumbnails, and download export
 * packages, with HTTP Range support so phones can seek in a video. Every denial is logged.
 *
 * The HTTP side lives in a Pages Router API route (src/pages/api/media), because App Router
 * route handlers in Next 16.5 drop Content-Length; this module is plain Node so it can be
 * tested without a server.
 */
import { buildCtx, authorizeAsset, getObject, hasRole, logAccess, readSession, type Asset, type Ctx } from '@/server/core';
import { ForbiddenError, NotFoundError, isAppError } from '@/lib/errors';
import { renderStill } from '@/server/providers/video';
import { getScriptRevision } from './scripts';
import { specForRevision } from './spec';

export const ASSET_ID_RE = /^ast_[a-z2-7]{16}$/;

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` → inclusive range; `unsatisfiable` → 416; null → no Range header. */
export function parseRange(header: string | null | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (header === undefined || header === null || header === '') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '') || size === 0) return 'unsatisfiable';
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return 'unsatisfiable';
  return { start, end };
}

export interface MediaResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
}

function text(status: number, message: string): MediaResponse {
  return { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, body: Buffer.from(message, 'utf8') };
}

// Audio plays inline too: a presenter's voice sample and spoken lines are listened to in the console.
const INLINE = /^(video\/|audio\/|image\/|text\/vtt|application\/x-subrip)/;

function dispositionOf(asset: Asset): string {
  const name = (asset.label || asset.id).replace(/[^\x20-\x7e]/g, '_').replace(/["\\/]/g, '_').slice(0, 120);
  const mode = INLINE.test(asset.mime) && asset.kind !== 'export' ? 'inline' : 'attachment';
  return `${mode}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(asset.label || asset.id)}`;
}

/**
 * Answer one media request: 200 with the whole file, 206 for a satisfiable Range, 416 when it
 * is not, 403 for another workspace or a read-only member, 404 for an unknown id.
 * Must be called outside any database scope (it records access decisions).
 */
export async function serveMedia(ctx: Ctx, assetId: string, req: { method: string; range?: string | null }): Promise<MediaResponse> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return { ...text(405, 'Method not allowed'), headers: { Allow: 'GET, HEAD' } };
  if (!ASSET_ID_RE.test(assetId)) return text(404, 'Not found');
  let asset: Asset;
  try {
    if (!hasRole(ctx, 'editor')) {
      await logAccess(
        { workspaceId: ctx.workspaceId, actorType: ctx.actor.type, actorId: ctx.actor.id, resourceType: 'asset', resourceId: assetId, action: 'stream', decision: 'deny', reason: 'read_only_role' },
        { now: ctx.now() },
      );
      throw new ForbiddenError('Only owners and editors can open media files.');
    }
    asset = await authorizeAsset(ctx, assetId, { purpose: 'stream' });
  } catch (error) {
    if (error instanceof NotFoundError) return text(404, 'Not found');
    if (error instanceof ForbiddenError) return text(403, error.message);
    throw error;
  }
  const bytes = await getObject(asset.workspaceId, asset.storageKey);
  if (!bytes) return text(404, 'Not found');
  const size = bytes.length;
  const headers: Record<string, string> = {
    'Content-Type': asset.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ETag: `"${asset.sha256}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': dispositionOf(asset),
  };
  const range = parseRange(req.range, size);
  if (range === 'unsatisfiable') {
    return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' }, body: null };
  }
  if (range === null) {
    return { status: 200, headers: { ...headers, 'Content-Length': String(size) }, body: req.method === 'HEAD' ? null : bytes };
  }
  const length = range.end - range.start + 1;
  return {
    status: 206,
    headers: { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(length) },
    body: req.method === 'HEAD' ? null : bytes.subarray(range.start, range.end + 1),
  };
}

/** A still of one storyboard scene (free: no budget, no FFmpeg). Viewers may see storyboards. */
export async function serveSceneStill(ctx: Ctx, revisionId: string, sceneIndex: number, width = 360): Promise<MediaResponse> {
  if (!hasRole(ctx, 'viewer')) return text(403, 'You do not have access to this workspace.');
  const revision = /^scr_[a-z2-7]{16}$/.test(revisionId) ? await getScriptRevision(ctx, revisionId) : null;
  if (!revision) return text(404, 'Not found');
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || sceneIndex >= revision.storyboard.length) return text(404, 'Not found');
  try {
    const { spec } = await specForRevision(ctx, revision, { missingImages: 'placeholder', purpose: 'preview' });
    const png = await renderStill(spec, sceneIndex, { width: Math.min(Math.max(Math.round(width), 120), 720) });
    return {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(png.length),
        'Cache-Control': 'private, max-age=300',
        ETag: `"${revision.contentHash.slice(0, 32)}-${sceneIndex}-${width}"`,
        'X-Content-Type-Options': 'nosniff',
      },
      body: png,
    };
  } catch (error) {
    if (isAppError(error)) return text(422, error.message);
    throw error;
  }
}

/** The signed-in user's context from the session cookie value, or null. */
export async function ctxFromSessionToken(token: string | undefined): Promise<Ctx | null> {
  if (!token) return null;
  const session = await readSession(token);
  if (!session || !session.workspace || !session.role) return null;
  return buildCtx(session.workspace, { type: 'user', id: session.user.id, role: session.role, name: session.user.name });
}
