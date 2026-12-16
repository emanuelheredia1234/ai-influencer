/**
 * Release 02 exit test: an approved export opens on a phone; rejected assets and over-budget
 * jobs stay blocked (REQUIREMENTS C3, C4, B6, D1).
 */
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { getJobByTaskKey, getObject } from '@/server/core';
import {
  approveRender,
  approveScript,
  buildExport,
  draftScript,
  getExport,
  getRender,
  HUMAN_ITEMS,
  rejectRender,
  requestRender,
  runQualityCheck,
  serveMedia,
  setChecklistItem,
  setVideoRendererOverride,
} from '@/server/creative';
import { createLink } from '@/server/traffic';
import { useTestDb as attachTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, type MondayMap } from '../creative/helpers';

attachTestDb({ postgres: true });
afterEach(() => setVideoRendererOverride(null));

async function renderAndReview(m: MondayMap, creativeId: string) {
  await createLink(m.ctx, {
    campaignId: m.campaign.id,
    creativeId,
    placementCode: creativeId === m.worked.id ? 'P1' : 'P2',
    channel: 'tiktok',
    destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
    destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
  });
  const rev = await approveScript(m.ctx, (await draftScript(m.ctx, creativeId)).id);
  const { render } = await requestRender(m.ctx, rev.id);
  await drainAll(m.ctx, m.clock);
  const review = await runQualityCheck(m.ctx, render.id);
  for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, review.id, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
  return { rev, render: (await getRender(m.ctx, render.id))! };
}

describe('release 02: creative export', () => {
  it('an approved vertical clip with captions and disclosure exports, and streams to a phone player', async () => {
    // The sample workspace renders with the simulator on any machine (no FFmpeg needed).
    const m = await setupMondayMap({ isDemo: true, name: 'Release 02 studio' });
    const { render } = await renderAndReview(m, m.worked.id);
    expect(render).toMatchObject({ status: 'succeeded', width: 1080, height: 1920 });
    await approveRender(m.ctx, render.id);

    await buildExport(m.ctx, m.worked.id);
    await drainAll(m.ctx, m.clock);
    const job = (await getJobByTaskKey(m.ctx, `export:${render.id}`))!;
    expect(job.status).toBe('succeeded');
    const pkg = (await getExport(m.ctx, job.result!.assetId as string))!;
    expect(pkg.asset).toMatchObject({ kind: 'export', mime: 'application/zip', publicOk: false });
    const zip = unzipSync(new Uint8Array((await getObject(m.ctx.workspaceId, pkg.asset.storageKey))!));
    expect(Object.keys(zip)).toEqual(expect.arrayContaining(['video.mp4', 'captions.srt', 'captions.vtt', 'script.txt', 'caption-copy.txt', 'posting-checklist.md']));
    expect(new TextDecoder().decode(zip['script.txt'])).toMatch(/AI presenter/);

    // A phone player asks for byte ranges of the MP4; the server answers like a media server.
    const head = await serveMedia(m.ctx, render.videoAssetId!, { method: 'GET', range: 'bytes=0-1023' });
    expect(head.status).toBe(206);
    expect(head.headers).toMatchObject({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
    expect(head.headers['Content-Disposition']).toMatch(/^inline;/);
  });

  it('a rejected render stays blocked: no export, no approval afterwards', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Release 02 rejected' });
    const { render } = await renderAndReview(m, m.tour.id);
    await rejectRender(m.ctx, render.id, 'Hands look wrong in the overhead shot.');
    await expect(buildExport(m.ctx, m.tour.id)).rejects.toMatchObject({ code: 'not_approved' });
    await expect(approveRender(m.ctx, render.id)).rejects.toBeTruthy();
  });

  it('an over-budget render stays blocked with nothing spent', async () => {
    // $99 limit with $97.50 already committed: a $2.50 clip does not fit after the first.
    const m = await setupMondayMap({ isDemo: true, name: 'Release 02 budget', fixedMinor: 9650 });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const first = await requestRender(m.ctx, rev.id);
    expect(first.blocked).toBe(false);
    await drainAll(m.ctx, m.clock);
    const second = await requestRender(m.ctx, rev.id);
    expect(second.blocked).toBe(true);
    expect(second.hold).toMatchObject({ code: 'insufficient' });
    expect(second.render).toMatchObject({ status: 'blocked', costReservationId: null, jobId: null });
    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, second.render.id))!.status).toBe('blocked');
  });
});
