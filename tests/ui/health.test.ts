import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GET } from '@/app/api/health/route';
import { registerJobHandler, registeredJobTypes } from '@/server/core';
import { useTestDb } from '../helpers/db';

const call = (query = '') => GET(new Request(`http://studio.test/api/health${query}`));

describe('GET /api/health', () => {
  useTestDb();

  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    delete (globalThis as { __studioFfmpegProbe?: unknown }).__studioFfmpegProbe;
  });

  it('answers { ok, time } and nothing else by default', async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['ok', 'time']);
    expect(body.ok).toBe(true);
    expect(new Date(String(body.time)).toISOString()).toBe(body.time);
  });

  it('with ?deep=1 reports how the parts are wired', async () => {
    process.env.FFMPEG_PATH = '/nonexistent/ffmpeg-for-test';
    registerJobHandler('test.health', async () => ({ status: 'succeeded' }));
    const response = await call('?deep=1');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      database: { reachable: true, engine: 'pglite' },
      storage: { driver: 'memory' },
      ffmpeg: { detected: false },
      worker: { running: false, enabled: false },
      jobs: { registeredTypes: registeredJobTypes().length },
      appSecret: { source: 'test' },
    });
    expect((body.jobs as { registeredTypes: number }).registeredTypes).toBeGreaterThanOrEqual(1);
    expect(['role', 'off']).toContain((body.database as { rowLevelSecurity: string }).rowLevelSecurity);
    expect(Object.keys(body).sort()).toEqual(['appSecret', 'database', 'ffmpeg', 'jobs', 'ok', 'storage', 'time', 'worker']);
  });

  it('detects FFmpeg by running `<path> -version` and reading the exit code', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'studio-health-'));
    try {
      const works = path.join(dir, 'ffmpeg-ok');
      const broken = path.join(dir, 'ffmpeg-broken');
      writeFileSync(works, '#!/bin/sh\n[ "$1" = "-version" ] && exit 0\nexit 2\n', { mode: 0o755 });
      writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      process.env.FFMPEG_PATH = works;
      expect(((await (await call('?deep=true')).json()) as { ffmpeg: unknown }).ffmpeg).toEqual({ detected: true });

      // A different path is probed afresh instead of reusing the cached answer.
      process.env.FFMPEG_PATH = broken;
      expect(((await (await call('?deep=1')).json()) as { ffmpeg: unknown }).ffmpeg).toEqual({ detected: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never includes a secret, a connection string, a path or an email address', async () => {
    process.env.DATABASE_URL_SHADOW = 'postgres://studio:hunter2@db.internal:5432/studio';
    process.env.APP_SECRET = 'env-secret-value-that-must-not-leak-0001';
    process.env.STRIPE_SECRET_KEY = 'sk_test_must_not_leak';
    const text = await (await call('?deep=1')).text();
    for (const forbidden of ['test-secret', 'must-not-leak', 'must_not_leak', 'hunter2', 'postgres://', 'db.internal', '/tmp', '/home', '@']) {
      expect(text, forbidden).not.toContain(forbidden);
    }
  });
});
