import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations } from '@/db/schema';
import { getBudgetSummary } from '@/server/core';
import {
  approveScript,
  cancelRender,
  draftScript,
  editScript,
  getRender,
  requestRender,
  setVideoRendererOverride,
} from '@/server/creative';
import { getCurrentOfferVersion, setCheckoutPrice } from '@/server/evidence';
import { reviseOffer } from '@/server/evidence/offers';
import { MediaError } from '@/server/media';
import type { VideoRenderer } from '@/server/providers/video';
import { useTestDb } from '../helpers/db';
import { drainAll, setupMondayMap, useSimulatorRenderer } from './helpers';

describe('review: creative gates', () => {
  useTestDb();
  afterEach(() => setVideoRendererOverride(null));

  it('refuses a price written as on-screen handwriting while price copy is suppressed', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.worked.id);
    await setCheckoutPrice(m.ctx, m.product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    // Remove the spoken price, but write "$12" on the sample page (drawn on the frame by the renderer).
    const scenes = rev.storyboard.map((s, i) => {
      if (i === 3) return { ...s, line: 'Preview Monday Map and see the full planner.', showsPrice: false };
      if (i === 1) return { ...s, visual: { ...s.visual, handwriting: [{ text: 'Only $12!', x: 0.4, y: 0.4 }] } };
      return s;
    });
    const edited = await editScript(m.ctx, rev.id, { scenes });
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'price_suppressed' });
  });

  it('refuses invented personal experience in the caption copy (P5)', async () => {
    const m = await setupMondayMap();
    const rev = await draftScript(m.ctx, m.tour.id);
    const edited = await editScript(m.ctx, rev.id, { captionCopy: 'I use this every Sunday and my clients love it.' });
    await expect(approveScript(m.ctx, edited.id)).rejects.toMatchObject({ code: 'personal_experience' });
  });

  it('an offer change to a field the approved script does not use does not block its render', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    const approved = await approveScript(m.ctx, (await draftScript(m.ctx, m.tour.id)).id);
    const current = (await getCurrentOfferVersion(m.ctx, m.product.id))!;
    await reviseOffer(m.ctx, current, { objections: ['Can I print it at home?'] }, { reason: 'Added a buyer question.' });
    // The script relies on title, price, checkout link and preview only: nothing it uses changed.
    const result = await requestRender(m.ctx, approved.id);
    expect(result.render.status).toBe('queued');
  });

  it('a render cancelled while running keeps the cost the renderer reported', async () => {
    const m = await setupMondayMap();
    const sim = await useSimulatorRenderer();
    let renderId = '';
    const interrupted: VideoRenderer = {
      ...sim,
      render: async () => {
        await cancelRender(m.ctx, renderId);
        throw Object.assign(new MediaError('aborted', 'The render was cancelled.'), { actualCostMinor: 200 });
      },
    };
    setVideoRendererOverride(interrupted);
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const { render } = await requestRender(m.ctx, rev.id);
    renderId = render.id;
    await drainAll(m.ctx, m.clock);
    const after = (await getRender(m.ctx, render.id))!;
    expect(after.status).toBe('cancelled');
    const [reservation] = await withSystem((tx) =>
      tx.select().from(costReservations).where(and(eq(costReservations.id, render.costReservationId!))),
    );
    // The UI promises "A render already running stops; anything it cost is kept."
    expect(reservation).toMatchObject({ status: 'settled', actualMinor: 200 });
    expect((await getBudgetSummary(m.ctx))!.spentMinor).toBe(200);
  });
});
