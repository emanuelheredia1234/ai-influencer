/**
 * Review (docs vs code): README, SETUP, ARCHITECTURE §14 and .env.example say the default port
 * is 3000, and `npm run dev` / `npm start` bind `${PORT:-3000}`. `env.port` in src/lib/env.ts
 * falls back to 5000, so `appUrl()` without APP_URL and PORT returns http://localhost:5000.
 * Inside `next dev` Next sets PORT itself, but the separate worker (`npm run worker`, SETUP
 * "To run the job worker as its own process") and `npm run db:seed` do not: the worker's
 * `delivery.send` job builds the buyer's order link from `appUrl()` (commerce/delivery.ts,
 * `baseUrlOf(undefined)`), so the emailed link points at port 5000 while the app is on 3000.
 *
 * Expected: the documented default, http://localhost:3000.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appUrl, env } from '@/lib/env';

const KEYS = ['PORT', 'APP_URL', 'REPLIT_DOMAINS', 'REPLIT_DEV_DOMAIN', 'REPLIT_DEPLOYMENT'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('default port', () => {
  it('is 3000, as documented and as the npm scripts bind', () => {
    expect(env.port).toBe(3000);
    expect(appUrl()).toBe('http://localhost:3000');
  });
});
