import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog } from '@/db/schema';
import { createAsset } from '@/server/core';
import {
  approveScript,
  draftScript,
  getCampaign,
  getCreative,
  getExport,
  getRender,
  getScriptRevision,
  listCampaigns,
  listCreatives,
  listPresenters,
  parseRange,
  requestRender,
  serveMedia,
  serveSceneStill,
} from '@/server/creative';
import { useTestDb } from '../helpers/db';
import { asPublic, asRole, createTestWorkspace } from '../helpers/factories';
import { setupMondayMap } from './helpers';

describe('creative: media streaming with Range (release 02, F6)', () => {
  useTestDb();

  it('parses byte ranges like a media server', () => {
    expect(parseRange(null, 1000)).toBeNull();
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=990-5000', 1000)).toEqual({ start: 990, end: 999 });
    expect(parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=5-2', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
    expect(parseRange('items=0-1', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-1,5-6', 1000)).toBe('unsatisfiable');
  });

  it('serves whole files, partial content, HEAD and 416 with exact lengths; owners and editors only', async () => {
    const { ctx } = await createTestWorkspace();
    const bytes = Buffer.alloc(1000, 7);
    bytes.write('ftyp', 4);
    const asset = await createAsset(ctx, { kind: 'render', label: 'B03 render.mp4', bytes, mime: 'video/mp4' });

    const full = await serveMedia(ctx, asset.id, { method: 'GET' });
    expect(full.status).toBe(200);
    expect(full.headers).toMatchObject({ 'Content-Length': '1000', 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' });
    expect(full.headers['Content-Disposition']).toMatch(/^inline;/);
    expect(full.body!.equals(bytes)).toBe(true);

    const part = await serveMedia(ctx, asset.id, { method: 'GET', range: 'bytes=4-7' });
    expect(part.status).toBe(206);
    expect(part.headers).toMatchObject({ 'Content-Range': 'bytes 4-7/1000', 'Content-Length': '4' });
    expect(part.body!.toString('latin1')).toBe('ftyp');

    const tail = await serveMedia(ctx, asset.id, { method: 'GET', range: 'bytes=-10' });
    expect(tail.headers).toMatchObject({ 'Content-Range': 'bytes 990-999/1000', 'Content-Length': '10' });

    const head = await serveMedia(ctx, asset.id, { method: 'HEAD', range: 'bytes=0-1' });
    expect([head.status, head.headers['Content-Length'], head.body]).toEqual([206, '2', null]);

    const bad = await serveMedia(ctx, asset.id, { method: 'GET', range: 'bytes=2000-' });
    expect([bad.status, bad.headers['Content-Range']]).toEqual([416, 'bytes */1000']);

    expect((await serveMedia(ctx, asset.id, { method: 'POST' })).status).toBe(405);
    expect((await serveMedia(ctx, 'ast_aaaaaaaaaaaaaaaa', { method: 'GET' })).status).toBe(404);
    expect((await serveMedia(ctx, '../../etc/passwd', { method: 'GET' })).status).toBe(404);
    expect((await serveMedia(asRole(ctx, 'editor'), asset.id, { method: 'GET' })).status).toBe(200);
    expect((await serveMedia(asRole(ctx, 'viewer'), asset.id, { method: 'GET' })).status).toBe(403);
    expect((await serveMedia(asPublic(ctx), asset.id, { method: 'GET' })).status).toBe(403);

    // Another workspace is refused and the refusal is logged (F6).
    const other = await createTestWorkspace({ name: 'Other studio' });
    expect((await serveMedia(other.ctx, asset.id, { method: 'GET' })).status).toBe(403);
    const denials = await withSystem((tx) => tx.select().from(accessLog).where(and(eq(accessLog.resourceId, asset.id), eq(accessLog.decision, 'deny'))));
    expect(denials.map((d) => d.reason).sort()).toEqual(['cross_workspace', 'read_only_role', 'read_only_role']);

    const zip = await createAsset(ctx, { kind: 'export', label: 'C1-B03-export.zip', bytes: Buffer.from('PK\u0003\u0004zip'), mime: 'application/zip' });
    expect((await serveMedia(ctx, zip.id, { method: 'GET' })).headers['Content-Disposition']).toMatch(/^attachment; filename="C1-B03-export.zip"/);
  });
});

describe('creative: workspace isolation', () => {
  useTestDb();

  it('another workspace sees none of the campaigns, scripts, renders, stills or exports', async () => {
    const m = await setupMondayMap();
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    const still = await serveSceneStill(m.ctx, rev.id, 1, 180);
    expect(still.status).toBe(200);
    expect(still.headers['Content-Type']).toBe('image/png');

    const other = await createTestWorkspace({ name: 'Other studio', now: m.clock.now });
    expect(await listCampaigns(other.ctx)).toEqual([]);
    expect(await listCreatives(other.ctx)).toEqual([]);
    expect(await listPresenters(other.ctx)).toEqual([]);
    expect(await getCampaign(other.ctx, m.campaign.id)).toBeNull();
    expect(await getCreative(other.ctx, m.worked.id)).toBeNull();
    expect(await getScriptRevision(other.ctx, rev.id)).toBeNull();
    expect(await getRender(other.ctx, render.id)).toBeNull();
    await expect(requestRender(other.ctx, rev.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(draftScript(other.ctx, m.worked.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await serveSceneStill(other.ctx, rev.id, 0)).status).toBe(404);
    expect(await getExport(other.ctx, m.sample.asset.id)).toBeNull();
  });
});
