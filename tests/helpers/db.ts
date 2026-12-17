import { afterAll, beforeAll } from 'vitest';
import { closeEngine, createEngine, setEngine, type Engine } from '@/db/client';

/**
 * Give the current test file its own database.
 * Default: a fresh in-memory embedded Postgres. With TEST_DATABASE_URL set and
 * `{ postgres: true }`, a throwaway schema-less database on that server is used instead,
 * which is how the real-concurrency tests run.
 */
export function useTestDb(opts: { postgres?: boolean } = {}): { engine: () => Engine } {
  let engine: Engine | undefined;
  let adminUrl: string | undefined;
  let dbName: string | undefined;

  beforeAll(async () => {
    const base = process.env.TEST_DATABASE_URL;
    if (opts.postgres && base) {
      const { Client } = await import('pg');
      dbName = `studio_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      adminUrl = base;
      const admin = new Client({ connectionString: base });
      await admin.connect();
      await admin.query(`CREATE DATABASE ${dbName}`);
      await admin.end();
      const url = new URL(base);
      url.pathname = `/${dbName}`;
      engine = await createEngine({ url: url.toString(), migrate: true });
    } else {
      engine = await createEngine({ dataDir: ':memory:', migrate: true });
    }
    setEngine(engine);
  });

  afterAll(async () => {
    await closeEngine();
    if (adminUrl && dbName) {
      const { Client } = await import('pg');
      const admin = new Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        // FORCE cannot end a backend the test role does not own (an autovacuum worker that
        // happens to be on the throwaway database): wait for it to finish and try again.
        for (let attempt = 1; ; attempt++) {
          try {
            await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
            break;
          } catch (error) {
            if ((error as { code?: string }).code !== '42501' || attempt >= 20) throw error;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
        }
      } finally {
        await admin.end();
      }
    }
  });

  return {
    engine: () => {
      if (!engine) throw new Error('Test database is not ready yet.');
      return engine;
    },
  };
}

/** True when a real Postgres server is available for concurrency tests. */
export const hasRealPostgres = Boolean(process.env.TEST_DATABASE_URL);
