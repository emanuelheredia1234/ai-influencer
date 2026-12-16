/**
 * Review finding (demo isolation, M5): a visitor who follows a tracked link of the finished
 * sample workspace (e.g. /go/mm-a01, which the sample shows on Links and in its posts) is
 * recorded as a real human click of that workspace. The sample is meant to be a fixed record
 * that reproduces the blueprint exactly (REQUIREMENTS M5: 300 / 200 / 500 clicks), and a
 * visitor's purchase there is already kept out as a test order; clicks are not. Observed on a
 * dev server with the demo seed: three phone-browser requests to /go/mm-a01 turned the Revenue
 * funnel into 303 / 200 / 503 clicks for December 2026.
 */
import { describe, expect, it } from 'vitest';
import { systemCtx } from '@/server/core';
import { DEMO_NOW, PILOT_PERIOD } from '@/server/demo';
import { funnelTable } from '@/server/measurement';
import { resolveRedirect } from '@/server/traffic';
import { asRole } from '../helpers/factories';
import { useTestDb as attachTestDb } from '../helpers/db';
import { SEED_TIMEOUT_MS, seedDemoOnce } from '../demo/helpers';

attachTestDb();

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
/** A visitor today: inside the sample's reporting month. */
const WALL = new Date('2026-12-16T12:00:00.000Z');

describe('flows/demo: visitors do not change the sample figures', () => {
  it(
    'a visitor click on a sample tracked link leaves the M5 click counts at 300 / 200 / 500',
    async () => {
      const ids = (await seedDemoOnce()).workspaceIds;
      const pilot = asRole(await systemCtx(ids[0]!, { now: () => DEMO_NOW }), 'viewer');
      const before = await funnelTable(pilot, { period: PILOT_PERIOD });
      expect(before.total.clicks).toBe(500);

      const headers: Record<string, string> = { 'user-agent': IPHONE, accept: 'text/html', 'accept-language': 'en-US' };
      const result = await resolveRedirect({ slug: 'mm-a01', method: 'GET', header: (name) => headers[name.toLowerCase()] ?? null, now: WALL }, { log: () => undefined });
      expect(result.kind).toBe('redirect');

      const after = await funnelTable(pilot, { period: PILOT_PERIOD });
      const tour = after.rows.find((r) => r.angle === 'product_tour')!;
      expect({ tour: tour.clicks, total: after.total.clicks }).toEqual({ tour: 300, total: 500 });
    },
    SEED_TIMEOUT_MS,
  );
});
