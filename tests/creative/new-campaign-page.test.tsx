import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '@/server/core';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { createTestOfferVersion, createTestProduct } from '../helpers/records';
import { html } from '../ui/render';

const current = vi.hoisted(() => ({ ctx: null as Ctx | null }));
vi.mock('@/app/(studio)/app/_lib/ctx', () => ({ getPageCtx: async () => current.ctx! }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

const { default: NewCampaignPage } = await import('@/app/(studio)/app/campaigns/new/page');
const { buildPreviewHref } = await import('@/app/(studio)/app/products/_lib');

attachTestDb();

const appDir = path.resolve(import.meta.dirname, '../../src/app/(studio)/app');

describe('/app/campaigns/new (S1, S4)', () => {
  it('preselects the product named by ?productId and carries it into the preview form', async () => {
    const clock = fixedClock();
    const { ctx } = await createTestWorkspace({ now: clock.now });
    current.ctx = ctx;
    const first = await createTestProduct(ctx, 'Monday Map');
    await createTestOfferVersion(ctx, first);
    const second = await createTestProduct(ctx, 'Sunday Sheet');
    const offer = await createTestOfferVersion(ctx, second);

    const markup = html(await NewCampaignPage({ searchParams: Promise.resolve({ productId: second }) }));
    expect(markup).toContain(`<input type="hidden" name="productId" value="${second}"/>`);
    expect(markup).toContain(`<input type="hidden" name="offerVersionId" value="${offer}"/>`);
    expect(markup).toContain('Build campaign preview');

    // Without the parameter and with two products, nothing is chosen for the owner.
    const none = html(await NewCampaignPage({ searchParams: Promise.resolve({}) }));
    expect(none).not.toContain('name="offerVersionId"');
  });

  it('the product page, the home queue and a released idea link to that route', () => {
    expect(buildPreviewHref('prod_abc')).toBe('/app/campaigns/new?productId=prod_abc');
    expect(readFileSync(path.join(appDir, 'products/[id]/page.tsx'), 'utf8')).toContain('href={buildPreviewHref(id)}');
    for (const page of ['page.tsx', 'preview/page.tsx']) {
      const source = readFileSync(path.join(appDir, page), 'utf8');
      expect(source, page).toContain('href="/app/campaigns/new"');
    }
    expect(readFileSync(path.join(appDir, 'ideas/_parts/concept-card.tsx'), 'utf8')).toContain('/app/campaigns/new?productId=');
  });
});
