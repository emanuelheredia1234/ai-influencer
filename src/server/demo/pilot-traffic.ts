/**
 * The December pilot's traffic and sales (REQUIREMENTS M5, A1–A7, O1–O6, Q3):
 *
 *   product tour    300 clicks · 240 sessions (216 visitors) · 24 starts · 6 paid · 1 refunded
 *   worked example  200 clicks · 160 sessions (144 visitors) · 26 starts · 10 paid
 *   plus two paid orders that arrive with no tracked link (unlinked), a few link previews and
 *   bots that the redirect filters out, and the 34 checkouts that were never paid (they expire).
 *
 * Every row is created through the public flow (redirect → session → checkout → mock payment),
 * in time order on the demo clock, spread over 2–14 December.
 */
import { refundOrder } from '@/server/commerce';
import { DAY, HOUR, MINUTE } from '@/lib/time';
import { PILOT, TIMELINE } from './constants';
import type { Seed } from './context';
import type { Pilot, PilotVideo } from './pilot-creative';
import { BOT_UA, PREVIEW_UA, paySampleCheckout, phoneAgent, startSampleCheckout, visit } from './visits';

/** `count` of `total` items, spread evenly: item i is picked when the running share steps up. */
export function spreadPick(i: number, count: number, total: number): boolean {
  if (total <= 0 || count <= 0) return false;
  return Math.floor(((i + 1) * count) / total) > Math.floor((i * count) / total);
}

interface Spec {
  clicks: number;
  excludedClicks: number;
  sessions: number;
  visitors: number;
  starts: number;
  paid: number;
}

type Step =
  | { at: number; kind: 'click'; video: PilotVideo; spec: Spec; index: number }
  | { at: number; kind: 'excluded'; video: PilotVideo; index: number }
  | { at: number; kind: 'unlinked'; index: number };

export interface PilotSales {
  tourOrderIds: string[];
  workedOrderIds: string[];
  unlinkedOrderIds: string[];
  refundedOrderId: string;
}

export async function seedPilotTraffic(seed: Seed, pilot: Pilot): Promise<PilotSales> {
  const start = TIMELINE.trafficStart.getTime();
  const span = TIMELINE.trafficEnd.getTime() - start;
  const steps: Step[] = [];
  const plan: [PilotVideo, Spec, number][] = [
    [pilot.tour, PILOT.tour, 0.17],
    [pilot.worked, PILOT.worked, 0.61],
  ];
  for (const [video, spec, phase] of plan) {
    for (let i = 0; i < spec.clicks; i++) steps.push({ at: start + Math.floor(((i + phase) / spec.clicks) * span), kind: 'click', video, spec, index: i });
    for (let i = 0; i < spec.excludedClicks; i++) steps.push({ at: start + Math.floor(((i + 0.5) / spec.excludedClicks) * span) + 7 * MINUTE, kind: 'excluded', video, index: i });
  }
  // Two buyers arrive without a tracked link (a shared bookmark, a stripped URL).
  steps.push({ at: start + 4 * DAY + 3 * HOUR, kind: 'unlinked', index: 0 });
  steps.push({ at: start + 9 * DAY + 5 * HOUR, kind: 'unlinked', index: 1 });
  steps.sort((a, b) => a.at - b.at || a.kind.localeCompare(b.kind));

  const sales: PilotSales = { tourOrderIds: [], workedOrderIds: [], unlinkedOrderIds: [], refundedOrderId: '' };
  const state = new Map<string, { sessions: number; starts: number; lastVisitor: string | null }>();
  let lastDrainDay = -1;

  for (const step of steps) {
    seed.clock.set(new Date(step.at));
    const day = Math.floor(step.at / DAY);
    if (day !== lastDrainDay) {
      // Deliveries, expiries and other due work run as the days pass.
      await seed.drain();
      lastDrainDay = day;
    }
    if (step.kind === 'excluded') {
      await visit(seed, {
        linkSlug: step.video.link.slug,
        pageSlug: pilot.page.slug,
        versionId: pilot.versionB,
        userAgent: step.index % 2 === 0 ? PREVIEW_UA : BOT_UA,
      });
      continue;
    }
    if (step.kind === 'unlinked') {
      seed.clock.advance(MINUTE);
      const orderId = await startSampleCheckout(seed, { versionId: pilot.versionB, sessionRef: null });
      seed.clock.advance(3 * MINUTE);
      await paySampleCheckout(seed, orderId);
      sales.unlinkedOrderIds.push(orderId);
      continue;
    }

    const { video, spec, index } = step;
    const s = state.get(video.creativeId) ?? { sessions: 0, starts: 0, lastVisitor: null };
    state.set(video.creativeId, s);
    const opensPage = spreadPick(index, spec.sessions, spec.clicks);
    if (!opensPage) {
      // Tapped, but the page never loaded (closed tab, slow network): a click without a session (A7).
      await visit(seed, { linkSlug: video.link.slug, pageSlug: pilot.page.slug, versionId: pilot.versionB, userAgent: phoneAgent(index), clickOnly: true });
      continue;
    }
    const k = s.sessions++;
    const returning = k > 0 && spreadPick(k, spec.sessions - spec.visitors, spec.sessions);
    const v = await visit(seed, {
      linkSlug: video.link.slug,
      pageSlug: pilot.page.slug,
      versionId: pilot.versionB,
      userAgent: phoneAgent(index),
      visitorId: returning ? s.lastVisitor : null,
    });
    s.lastVisitor = v.visitorId;
    if (!spreadPick(k, spec.starts, spec.sessions)) continue;

    const j = s.starts++;
    seed.clock.advance(2 * MINUTE);
    const orderId = await startSampleCheckout(seed, { versionId: pilot.versionB, sessionRef: v.sessionRef });
    if (!spreadPick(j, spec.paid, spec.starts)) continue;
    seed.clock.advance(4 * MINUTE);
    await paySampleCheckout(seed, orderId);
    (video.angle === 'product_tour' ? sales.tourOrderIds : sales.workedOrderIds).push(orderId);
  }

  // One buyer of the product tour asks for their money back: a full refund (O5).
  await seed.moveTo(TIMELINE.refundAt);
  const refunded = sales.tourOrderIds[0];
  if (!refunded) throw new Error('Demo seed: no product-tour order to refund.');
  await refundOrder(seed.ctx, refunded, { amountMinor: PILOT.priceMinor, requestKey: 'demo-full-refund-01', reason: 'requested_by_customer' });
  sales.refundedOrderId = refunded;
  await seed.drain();
  return sales;
}
