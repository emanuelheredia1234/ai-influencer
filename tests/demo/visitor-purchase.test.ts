/**
 * A visitor's mock purchase on a finished sample page is a test order: it is delivered (the
 * planner PDF downloads), but it is not part of the sample record and never counts as a sale.
 */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { landingPages, orders } from '@/db/schema';
import { publicCtx } from '@/server/core';
import { countsAsRevenue, getPublicOrder, issueBuyerDownloadLink, payMockCheckout, redeemDownloadToken, startCheckout } from '@/server/commerce';
import { useTestDb as attachTestDb } from '../helpers/db';
import { SEED_TIMEOUT_MS, seedDemoOnce } from './helpers';

attachTestDb();

const WALL = new Date('2026-12-16T12:00:00.000Z');

describe('visitor purchase on a finished sample', () => {
  it(
    'is delivered and left out of the sample figures',
    async () => {
      const ids = (await seedDemoOnce()).workspaceIds;
      const [page] = await withSystem((tx) => tx.select().from(landingPages).where(eq(landingPages.slug, 'monday-map-comparison-sample')));
      const ctx = await publicCtx(ids[1]!, { now: () => WALL });
      const started = await startCheckout(ctx, { landingPageVersionId: page!.currentVersionId!, sessionRef: null }, { baseUrl: 'https://example.test' });
      await payMockCheckout(started.orderId, {}, { now: () => WALL });

      const [order] = await withSystem((tx) => tx.select().from(orders).where(eq(orders.id, started.orderId)));
      expect({ status: order!.status, isTest: order!.isTest, isDemo: order!.isDemo, counts: countsAsRevenue(order!) }).toEqual({
        status: 'paid',
        isTest: true,
        isDemo: false,
        counts: false,
      });

      const view = await getPublicOrder(order!.publicToken, { now: () => WALL });
      expect(view?.canDownload).toBe(true);
      const link = await issueBuyerDownloadLink(order!.publicToken, { baseUrl: 'https://example.test', now: () => WALL });
      const file = await redeemDownloadToken(link.token, { now: () => WALL });
      expect(file.mime).toBe('application/pdf');
      expect(file.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    },
    SEED_TIMEOUT_MS,
  );
});
