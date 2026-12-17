/**
 * Review E5, end-to-end lens (statuses read correctly): a no-key workspace's video is composed by
 * FFmpeg from the real storyboard, with simulated presenter clips in its hook and call to action.
 * The latest-render card says exactly that ("Simulated presenter shots"), but the "All render
 * attempts" table calls the same video a "simulated placeholder", the words the app uses for
 * the stand-in clip made when FFmpeg is missing. The render's `settings.simulated` is now also
 * true for simulated presenter clips, and the table still reads it as "placeholder" (seen in the
 * browser run: "25.7 s, 1080×1920, simulated placeholder"). Needs FFmpeg; skipped otherwise.
 */
import { load } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';
import { approveScript, draftScript, getCampaign, getRender, requestRender, setPresenterProviderOverrides, setVideoRendererOverride } from '@/server/creative';
import { detectFfmpeg } from '@/server/media';
import { useTestDb as attachTestDb } from '../helpers/db';
import { html } from '../ui/render';
import { setupMondayMap } from '../creative/helpers';
import { approvedSimulatedLook, settleJobs } from '../creative/presenter-helpers';

const ffmpeg = await detectFfmpeg();
const current = vi.hoisted(() => ({ ctx: null as Ctx | null }));
vi.mock('@/app/(studio)/app/_lib/ctx', () => ({ getPageCtx: async () => current.ctx! }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/navigation', async (original) => ({ ...(await original<typeof import('next/navigation')>()), useRouter: () => ({ refresh: () => undefined }) }));

const { RendersTab } = await import('@/app/(studio)/app/campaigns/[id]/renders-tab');

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

describe.skipIf(!ffmpeg.ok)('e2e: a composed video with simulated presenter shots is not called a placeholder', () => {
  afterEach(() => {
    setVideoRendererOverride(null);
    setPresenterProviderOverrides(null);
  });

  it('the attempts table describes the render the way the render card does', async () => {
    const m = await setupMondayMap();
    current.ctx = m.ctx;
    // The real local renderer (FFmpeg) composes the video; the look and its clips are simulated.
    setVideoRendererOverride(null);
    await approvedSimulatedLook(m, { voice: false });
    const revision = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const { render } = await requestRender(m.ctx, revision.id);
    await settleJobs(m);
    const done = (await getRender(m.ctx, render.id))!;
    expect(done.status).toBe('succeeded');
    expect(done.settings.presenterSimulated).toBe(true);

    const campaign = (await getCampaign(m.ctx, m.campaign.id))!;
    const creative = campaign.creatives.find((c) => c.id === m.tour.id)!;
    const $ = load(html(await RendersTab({ ctx: m.ctx, campaign, creative })));
    const page = $('body').text().replace(/\s+/g, ' ');
    expect(page).toContain('Simulated presenter shots');
    const row = $('table tbody tr, [role="row"], li').filter((_, el) => /Attempt 1/.test($(el).text())).first().text().replace(/\s+/g, ' ');
    expect(row || page).not.toMatch(/simulated placeholder/i);
  }, 180_000);
});
