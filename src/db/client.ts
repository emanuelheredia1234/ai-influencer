import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { sql, type ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import { appSecretSource, setAppSecret } from '@/lib/crypto';
import { NestedScopeError, errorMessage } from '@/lib/errors';
import { runMigrations, type RawSql } from './migrate';
import * as schema from './schema';

export type Schema = typeof schema;
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export interface Engine {
  kind: 'postgres' | 'pglite';
  /** Where the data lives, for the Connections page. */
  location: string;
  db: Db;
  raw: RawSql;
  rlsMode: 'role' | 'off';
  /** False when the embedded database keeps data only in memory. */
  durable: boolean;
  close(): Promise<void>;
}

export interface EngineOptions {
  /** Postgres connection string. Omit for the embedded database. */
  url?: string;
  /** Embedded data directory, or ':memory:'. */
  dataDir?: string;
  migrate?: boolean;
}

/* ───────────── engine construction ───────────── */

async function createPostgresEngine(url: string, migrate: boolean): Promise<Engine> {
  const { Pool } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new Pool({
    connectionString: url,
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
  });
  // A dropped idle connection must not crash the process.
  pool.on('error', (error) => console.error('[db] idle client error:', error.message));

  const raw: RawSql = {
    async exec(text) {
      await pool.query(text);
    },
    async rows<T>(text: string, params?: unknown[]) {
      return (await pool.query(text, params)).rows as T[];
    },
  };

  let rlsMode: Engine['rlsMode'] = 'off';
  if (migrate) {
    // One dedicated connection so the advisory lock and the statements share a session.
    const client = await pool.connect();
    try {
      const single: RawSql = {
        async exec(text) {
          await client.query(text);
        },
        async rows<T>(text: string, params?: unknown[]) {
          return (await client.query(text, params)).rows as T[];
        },
      };
      rlsMode = (await runMigrations(single, { lock: true })).rlsMode;
    } finally {
      client.release();
    }
  } else {
    rlsMode = await readRlsMode(raw);
  }

  let host = 'postgres';
  try {
    host = new URL(url).host;
  } catch {
    /* keep default */
  }
  return {
    kind: 'postgres',
    location: host,
    db: drizzle(pool, { schema }) as unknown as Db,
    raw,
    rlsMode,
    durable: true,
    close: () => pool.end(),
  };
}

async function createPgliteEngine(dataDir: string, migrate: boolean): Promise<Engine> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const memory = dataDir === ':memory:';
  if (!memory) mkdirSync(dataDir, { recursive: true });
  const client = memory ? new PGlite() : new PGlite(dataDir);
  await client.waitReady;

  const raw: RawSql = {
    async exec(text) {
      await client.exec(text);
    },
    async rows<T>(text: string, params?: unknown[]) {
      return (await client.query(text, params)).rows as T[];
    },
  };
  const rlsMode = migrate ? (await runMigrations(raw)).rlsMode : await readRlsMode(raw);
  return {
    kind: 'pglite',
    location: memory ? 'in memory' : dataDir,
    db: drizzle(client, { schema }) as unknown as Db,
    raw,
    rlsMode,
    durable: !memory,
    close: () => client.close(),
  };
}

async function readRlsMode(raw: RawSql): Promise<Engine['rlsMode']> {
  try {
    const rows = await raw.rows<{ value: string }>(`SELECT value FROM app_meta WHERE key = 'rls_mode'`);
    return rows[0]?.value === 'role' ? 'role' : 'off';
  } catch {
    return 'off';
  }
}

export async function createEngine(opts: EngineOptions = {}): Promise<Engine> {
  const migrate = opts.migrate ?? process.env.AUTO_MIGRATE !== 'false';
  const url = opts.url ?? (opts.dataDir ? undefined : process.env.DATABASE_URL);
  const engine = url
    ? await createPostgresEngine(url, migrate)
    : await createPgliteEngine(opts.dataDir ?? (process.env.PGLITE_DIR || undefined) ?? path.join(process.cwd(), '.data', 'pglite'), migrate);
  // Diagnostic switch for local debugging only; a production process always keeps RLS on.
  if (process.env.RLS_MODE === 'off' && process.env.NODE_ENV !== 'production') engine.rlsMode = 'off';
  await ensureAppSecret(engine);
  return engine;
}

/**
 * APP_SECRET should come from the environment. When it does not, keep the app usable by
 * storing a generated key in the database, and report it on Settings → Connections.
 */
async function ensureAppSecret(engine: Engine): Promise<void> {
  if (appSecretSource() === 'env' || appSecretSource() === 'test') return;
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 16) {
    setAppSecret(process.env.APP_SECRET, 'env');
    return;
  }
  const generated = randomBytes(32).toString('base64url');
  await engine.raw.rows(
    `INSERT INTO app_meta (key, value) VALUES ('app_secret_fallback', $1) ON CONFLICT (key) DO NOTHING`,
    [generated],
  );
  const rows = await engine.raw.rows<{ value: string }>(`SELECT value FROM app_meta WHERE key = 'app_secret_fallback'`);
  setAppSecret(rows[0]!.value, 'fallback');
}

/* ───────────── process-wide engine ───────────── */

const globalRef = globalThis as unknown as { __studioEngine?: Promise<Engine> };

export function getEngine(): Promise<Engine> {
  if (!globalRef.__studioEngine) {
    globalRef.__studioEngine = createEngine().catch((error) => {
      globalRef.__studioEngine = undefined;
      throw error;
    });
  }
  return globalRef.__studioEngine;
}

/** Replace the process-wide engine (tests, scripts). */
export function setEngine(engine: Engine | null): void {
  globalRef.__studioEngine = engine ? Promise.resolve(engine) : undefined;
}

export async function closeEngine(): Promise<void> {
  const pending = globalRef.__studioEngine;
  globalRef.__studioEngine = undefined;
  if (pending) await (await pending).close();
}

/* ───────────── scopes ───────────── */

type AfterCommit = () => void | Promise<void>;

type ScopeTarget = { kind: 'workspace'; workspaceId: string; tx: Tx } | { kind: 'system'; tx: Tx };

type Scope = ScopeTarget & {
  /** Work that must only happen once this transaction is durable (see `afterCommit`). */
  afterCommit: AfterCommit[];
};

const scopeStore = new AsyncLocalStorage<Scope>();

function describe(scope: Scope): string {
  return scope.kind === 'system' ? 'system' : `workspace(${scope.workspaceId})`;
}

/** Open the outermost transaction of a scope and, once it has committed, run what it deferred. */
async function runScope<T>(
  engine: Engine,
  open: (tx: Tx) => Promise<ScopeTarget>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const deferred: AfterCommit[] = [];
  const result = await engine.db.transaction(async (tx) => {
    const scope: Scope = { ...(await open(tx as Tx)), afterCommit: deferred };
    return scopeStore.run(scope, () => fn(tx as Tx));
  });
  for (const task of deferred) {
    try {
      await task();
    } catch (error) {
      // The transaction stands whatever happens here, so its caller must not see a failure.
      console.error('[db] a step deferred until after commit failed:', errorMessage(error));
    }
  }
  return result;
}

/**
 * Run `task` once the transaction open on this call chain has committed, and not at all if it
 * rolls back. With no transaction open it runs at once. For effects a rollback cannot undo
 * (deleting stored bytes): inside a re-entrant scope "my part is done" is not "it is durable".
 */
export async function afterCommit(task: AfterCommit): Promise<void> {
  const scope = scopeStore.getStore();
  if (scope) scope.afterCommit.push(task);
  else await task();
}

/**
 * Run `fn` in a transaction confined to one workspace: `app.workspace_id` is set and the
 * transaction runs as the non-privileged `studio_app` role, so row-level policies apply.
 * Re-entrant for the same workspace (the open transaction is reused).
 */
export async function withWorkspace<T>(workspaceId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!workspaceId) throw new Error('withWorkspace requires a workspace id.');
  const current = scopeStore.getStore();
  if (current) {
    if (current.kind === 'workspace' && current.workspaceId === workspaceId) return fn(current.tx);
    throw new NestedScopeError(describe(current), `workspace(${workspaceId})`);
  }
  const engine = await getEngine();
  return runScope(
    engine,
    async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
      if (engine.rlsMode === 'role') await tx.execute(sql`set local role studio_app`);
      return { kind: 'workspace', workspaceId, tx };
    },
    fn,
  );
}

/**
 * Run `fn` in a transaction that is NOT confined to a workspace. Only for identity records and
 * the few cross-workspace lookups (public slugs and tokens, webhook intake, job claiming).
 * Re-entrant inside another system scope.
 */
export async function withSystem<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const current = scopeStore.getStore();
  if (current) {
    if (current.kind === 'system') return fn(current.tx);
    throw new NestedScopeError(describe(current), 'system');
  }
  const engine = await getEngine();
  return runScope(engine, async (tx) => ({ kind: 'system', tx }), fn);
}

/** The scope currently open on this async call chain, if any. */
export function currentScope(): { kind: 'workspace' | 'system'; workspaceId?: string } | null {
  const scope = scopeStore.getStore();
  if (!scope) return null;
  return scope.kind === 'workspace' ? { kind: 'workspace', workspaceId: scope.workspaceId } : { kind: 'system' };
}

/** Rows of a raw `tx.execute(sql…)` result, whichever engine produced it. */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

export { schema };
