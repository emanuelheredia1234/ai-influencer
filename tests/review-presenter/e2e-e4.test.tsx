/**
 * Review E4, end-to-end lens (errors and holds have clear owner choices): when a presenter shot
 * is not made, the renders tab offers the owner's two real choices on the shot ("Try this shot
 * again", "Use the name card instead"). Under them the same page tells the owner to "Approve the
 * script on the Scripts tab, then render it", although the script is approved and was rendered:
 * the empty state does not know about presenter holds (seen at 360 px in the browser run, for a
 * blocked shot and for a render cancelled while its clips were being made).
 */
import { load } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';
import { approveScript, draftScript, getCampaign, getRender, requestRender, setPresenterProviderOverrides, setVideoRendererOverride } from '@/server/creative';
import { scriptPresenterSimulator } from '@/server/providers/presenter-video';
import { useTestDb as attachTestDb } from '../helpers/db';
import { html } from '../ui/render';
import { setupMondayMap, useSimulatorRenderer } from '../creative/helpers';
import { approvedSimulatedLook, settleJobs } from '../creative/presenter-helpers';

const current = vi.hoisted(() => ({ ctx: null as Ctx | null }));
vi.mock('@/app/(studio)/app/_lib/ctx', () => ({ getPageCtx: async () => current.ctx! }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/navigation', async (original) => ({ ...(await original<typeof import('next/navigation')>()), useRouter: () => ({ refresh: () => undefined }) }));

const { RendersTab } = await import('@/app/(studio)/app/campaigns/[id]/renders-tab');

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

describe('e2e: a blocked presenter shot gets one clear set of choices', () => {
  afterEach(() => {
    setVideoRendererOverride(null);
    setPresenterProviderOverrides(null);
  });

  it('does not tell the owner to approve a script that is approved and was rendered', async () => {
    const m = await setupMondayMap();
    current.ctx = m.ctx;
    setPresenterProviderOverrides({ stillClips: true });
    await useSimulatorRenderer();
    await approvedSimulatedLook(m, { voice: false });
    const revision = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    await scriptPresenterSimulator(m.ctx, 'fail');
    const { render } = await requestRender(m.ctx, revision.id);
    await settleJobs(m);
    expect((await getRender(m.ctx, render.id))!.settings.holdCode).toBe('presenter_failed');

    const campaign = (await getCampaign(m.ctx, m.campaign.id))!;
    const creative = campaign.creatives.find((c) => c.id === m.worked.id)!;
    const $ = load(html(await RendersTab({ ctx: m.ctx, campaign, creative })));
    const page = $('body').text().replace(/\s+/g, ' ');
    // The real choices are there...
    expect(page).toContain('Try this shot again');
    expect(page).toContain('Use the name card instead');
    // ...and the page must not send the owner back to approve the approved script.
    expect(page).not.toContain('Approve the script on the Scripts tab, then render it');
  }, 120_000);
});
