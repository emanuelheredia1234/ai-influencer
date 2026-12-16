import { createHash } from 'node:crypto';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { renders } from '@/db/schema';
import { getAsset, getBudgetSummary, getJobByTaskKey, getObject, setAssetPublic } from '@/server/core';
import {
  approveRender,
  approveScript,
  buildExport,
  draftScript,
  getExport,
  getQualityReview,
  getRender,
  HUMAN_ITEMS,
  latestApprovedRender,
  listExports,
  rejectRender,
  requestRender,
  runQualityCheck,
  setChecklistItem,
  setVideoRendererOverride,
} from '@/server/creative';
import { detectFfmpeg } from '@/server/media';
import { createLink } from '@/server/traffic';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { drainAll, setupMondayMap, useSimulatorRenderer, type MondayMap } from './helpers';

const hasFfmpeg = (await detectFfmpeg()).ok;

async function link(m: MondayMap, creativeId: string) {
  return createLink(m.ctx, {
    campaignId: m.campaign.id,
    creativeId,
    placementCode: 'P1',
    channel: 'tiktok',
    destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
    destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
  });
}

async function renderWorked(m: MondayMap) {
  const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
  const { render } = await requestRender(m.ctx, rev.id);
  await drainAll(m.ctx, m.clock);
  return { rev, render: (await getRender(m.ctx, render.id))! };
}

async function passHumanItems(m: MondayMap, reviewId: string) {
  for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, reviewId, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
}

describe('creative: quality review (C4) and export package (C3, D1)', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('runs the automated checks, waits for the human items, and only then lets the owner approve', async () => {
    // The sample workspace renders with the simulator, whatever the machine has.
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    const { render } = await renderWorked(m);
    expect(render.status).toBe('succeeded');
    expect(render.settings.simulated).toBe(true);

    let review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    const status = Object.fromEntries(review.checklist.map((c) => [c.key, c.status]));
    expect(status).toMatchObject({
      duration: 'pass',
      resolution: 'pass',
      audio_track: 'pass',
      disclosure_frame0: 'pass',
      caption_timing: 'pass',
      safe_area: 'pass',
      destination: 'fail',
      real_render: 'na',
      play_muted: 'pending',
      phone_destination: 'pending',
    });
    expect(review.status).toBe('blocked');
    expect(review.blockingIssue).toContain('tracked link');
    await expect(approveRender(m.ctx, render.id)).rejects.toMatchObject({ code: 'not_approved' });

    await link(m, m.worked.id);
    review = await runQualityCheck(m.ctx, render.id);
    expect(review.checklist.find((c) => c.key === 'destination')).toMatchObject({ status: 'pass' });
    expect(review.status).toBe('pending');
    await expect(setChecklistItem(m.ctx, review.id, { key: 'duration', status: 'pass' })).rejects.toMatchObject({ code: 'invalid' });

    await passHumanItems(m, review.id);
    review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    expect(review.status).toBe('passed');
    await expect(approveRender(asRole(m.ctx, 'editor'), render.id)).rejects.toMatchObject({ code: 'forbidden' });
    await approveRender(m.ctx, render.id);
    const approved = (await latestApprovedRender(m.ctx, m.worked.id))!;
    expect(approved).toMatchObject({ videoAssetId: render.videoAssetId, renderHash: render.renderHash, captionsAssetId: render.captionsSrtAssetId });
    expect((await getAsset(m.ctx, render.videoAssetId!))!.publicOk).toBe(true);
    // A rerun of the automated checks keeps the answers a person gave.
    expect((await runQualityCheck(m.ctx, render.id)).status).toBe('passed');
  });

  it('a video that was not made from the current storyboard fails the first-frame disclosure check', async () => {
    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    const { render } = await renderWorked(m);
    // The video no longer matches the storyboard it claims to show.
    await m.ctx.db((tx) => tx.update(renders).set({ settings: { ...render.settings, inputHash: 'not-this-spec' } }).where(eq(renders.id, render.id)));
    const review = await runQualityCheck(m.ctx, render.id);
    expect(review.checklist.find((c) => c.key === 'disclosure_frame0')).toMatchObject({ status: 'fail' });
    expect(review.status).toBe('blocked');
  });

  it.skipIf(!hasFfmpeg)(
    'release 02 exit: one real vertical clip with captions and disclosure is approved and exported; the zip holds the whole package',
    async () => {
      const m = await setupMondayMap();
      setVideoRendererOverride(null); // the real local FFmpeg renderer
      await link(m, m.worked.id);
      const { rev, render } = await renderWorked(m);
      expect(render).toMatchObject({ status: 'succeeded', width: 1080, height: 1920, provider: 'local_ffmpeg' });
      expect(render.durationMs).toBeGreaterThanOrEqual(19_500);
      expect(render.settings.simulated).toBe(false);
      const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
      expect(review.checklist.filter((c) => c.automated && c.status !== 'pass')).toEqual([]);
      await passHumanItems(m, review.id);
      await approveRender(m.ctx, render.id);

      await expect(buildExport(asRole(m.ctx, 'viewer'), m.worked.id)).rejects.toMatchObject({ code: 'forbidden' });
      const queued = await buildExport(m.ctx, m.worked.id);
      expect(queued).toMatchObject({ renderId: render.id, created: true });
      await drainAll(m.ctx, m.clock);
      const job = (await getJobByTaskKey(m.ctx, `export:${render.id}`))!;
      expect(job.status).toBe('succeeded');
      const pkg = (await getExport(m.ctx, job.result!.assetId as string))!;
      expect(pkg.asset).toMatchObject({ kind: 'export', publicOk: false, mime: 'application/zip' });
      expect(await getExport(asRole(m.ctx, 'viewer'), pkg.asset.id).catch((e: { code: string }) => e.code)).toBe('forbidden');
      expect((await listExports(m.ctx, m.worked.id)).map((e) => e.asset.id)).toEqual([pkg.asset.id]);

      const zip = unzipSync(new Uint8Array((await getObject(m.ctx.workspaceId, pkg.asset.storageKey))!));
      expect(Object.keys(zip).sort()).toEqual(
        ['call-to-action.txt', 'caption-copy.txt', 'captions.srt', 'captions.vtt', 'manifest.json', 'posting-checklist.md', 'script.txt', 'sources.txt', 'thumbnail.png', 'video.mp4'].sort(),
      );
      expect(createHash('sha256').update(zip['video.mp4']!).digest('hex')).toBe(render.renderHash);
      const textOf = (name: string) => Buffer.from(zip[name]!).toString('utf8');
      expect(textOf('script.txt')).toContain('Then put the grocery run one day earlier.');
      expect(textOf('captions.srt')).toContain('00:00:00,000 --> ');
      expect(textOf('sources.txt')).toMatch(/Monday Map\.pdf \(version 1\), page \d/);
      expect(textOf('sources.txt')).toContain('page 4');
      expect(textOf('call-to-action.txt')).toMatch(/tiktok \/ P1: https?:\/\/[^ ]+\/go\/mm-b01/);
      expect(textOf('posting-checklist.md')).toContain('Ad for Monday Map • AI presenter');
      expect(textOf('caption-copy.txt')).toBe(`${rev.captionCopy}\n`);
      expect(JSON.parse(textOf('manifest.json'))).toMatchObject({ renderHash: render.renderHash, simulated: false, creative: 'B01', campaign: 'C1' });

      // Release 02 exit: a rejected render stays blocked, and so does an over-budget job.
      await rejectRender(m.ctx, render.id, 'Wrong hand position in scene 2.');
      expect(await latestApprovedRender(m.ctx, m.worked.id)).toBeNull();
      expect((await getAsset(m.ctx, render.videoAssetId!))!.publicOk).toBe(false);
      await expect(buildExport(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'not_approved' });
      await expect(approveRender(m.ctx, render.id)).rejects.toMatchObject({ code: 'not_approved' });
      expect((await getBudgetSummary(m.ctx))!.spentMinor).toBe(250);
    },
    120_000,
  );

  it('release 02 exit: an over-budget render and a rejected asset stay blocked', async () => {
    const m = await setupMondayMap({ fixedMinor: 9800 });
    await useSimulatorRenderer();
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const first = await requestRender(m.ctx, rev.id);
    expect(first.blocked).toBe(true);
    await drainAll(m.ctx, m.clock);
    expect((await getRender(m.ctx, first.render.id))!.status).toBe('blocked');
    await expect(buildExport(m.ctx, m.worked.id)).rejects.toMatchObject({ code: 'not_approved' });

    // The owner withdraws the sample page from public use: the approved script can no longer render.
    await setAssetPublic(m.ctx, m.sample.asset.id, false);
    await expect(requestRender(m.ctx, rev.id)).rejects.toMatchObject({ code: 'asset_not_public' });
  });
});
