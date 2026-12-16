/**
 * Review: .env.example says "Copy to .env.local and fill in only what you need". Next.js loads
 * the copied file, so every empty `NAME=` becomes an empty string in process.env. The app must
 * still start with the embedded database.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEngine } from '@/db/client';

describe('.env.example copied as is', () => {
  it('the embedded database still opens', async () => {
    const text = readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
    const saved = { ...process.env };
    const cwd = process.cwd();
    const tmp = path.join(process.env.TMPDIR ?? '/tmp', `review-env-${process.pid}`);
    try {
      for (const line of text.split('\n')) {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (m) process.env[m[1]!] = m[2]!;
      }
      // Run from a scratch folder so no project .data is touched.
      const { mkdirSync } = await import('node:fs');
      mkdirSync(tmp, { recursive: true });
      process.chdir(tmp);
      const engine = await createEngine({ migrate: false });
      expect(engine.kind).toBe('pglite');
      await engine.close();
    } finally {
      process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  }, 60_000);
});
