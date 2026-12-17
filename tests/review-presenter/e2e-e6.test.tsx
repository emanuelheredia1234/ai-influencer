/**
 * Review E6, end-to-end lens (copy is truthful against the code): in a workspace without keys,
 * once the owner approves a simulated look, every video of that character carries simulated
 * presenter clips. The presenter's own page says so ("In the videos: A simulated realistic
 * person (made without a key) ... never published"). Settings → Connections tells the same owner
 * the opposite: "Without a key the studio offers a plainly simulated look that is never
 * published, and the presenter stays a drawn name card." (The landing FAQ has the same
 * sentence shape: "without one, videos show the drawn presenter over the page".)
 */
import { load } from 'cheerio';
import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';
import { useTestDb as attachTestDb } from '../helpers/db';
import { html } from '../ui/render';
import { setupMondayMap } from '../creative/helpers';
import { approvedSimulatedLook } from '../creative/presenter-helpers';

const current = vi.hoisted(() => ({ ctx: null as Ctx | null }));
vi.mock('@/app/(studio)/app/_lib/ctx', () => ({ getPageCtx: async () => current.ctx! }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/navigation', async (original) => ({ ...(await original<typeof import('next/navigation')>()), useRouter: () => ({ refresh: () => undefined }) }));

const { default: ConnectionsPage } = await import('@/app/(studio)/app/settings/connections/page');
const { default: PresenterPage } = await import('@/app/(studio)/app/presenters/[id]/page');

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

describe('e2e: Connections describes the presenter the videos actually show', () => {
  it('does not say the presenter stays a drawn name card when a simulated look is approved', async () => {
    const m = await setupMondayMap();
    current.ctx = m.ctx;
    await approvedSimulatedLook(m, { voice: false });
    const presenter = load(html(await PresenterPage({ params: Promise.resolve({ id: m.nora.presenter.id }), searchParams: Promise.resolve({}) })));
    expect(presenter('body').text().replace(/\s+/g, ' ')).toContain('A simulated realistic person (made without a key)');
    const connections = load(html(await ConnectionsPage()))('body').text().replace(/\s+/g, ' ');
    expect(connections).not.toContain('the presenter stays a drawn name card');
  }, 120_000);
});
