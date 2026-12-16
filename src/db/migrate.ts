import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Minimal surface the migrator needs; both engines provide it. */
export interface RawSql {
  /** Run one or more SQL statements with no parameters. */
  exec(sqlText: string): Promise<void>;
  /** Run one statement and return its rows. */
  rows<T = Record<string, unknown>>(sqlText: string, params?: unknown[]): Promise<T[]>;
}

export interface MigrationResult {
  applied: string[];
  rlsMode: 'role' | 'off';
}

export function migrationsDir(): string {
  return process.env.MIGRATIONS_DIR ?? path.join(process.cwd(), 'migrations');
}

function checksum(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Apply `migrations/NNNN_*.sql` in name order, once each, then run the repeatable
 * `post.sql` (row-level policies). Safe to call on every boot and from several processes:
 * on Postgres the run is serialized with an advisory lock.
 */
export async function runMigrations(raw: RawSql, opts: { lock?: boolean; dir?: string } = {}): Promise<MigrationResult> {
  const dir = opts.dir ?? migrationsDir();
  // The turbopackIgnore comments keep the Next.js build from tracing the whole project for
  // these runtime paths (the migrations folder is read from disk at boot).
  const files = readdirSync(/* turbopackIgnore: true */ dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();

  if (opts.lock) await raw.exec('SELECT pg_advisory_lock(727274001)');
  try {
    await raw.exec(`
      CREATE TABLE IF NOT EXISTS app_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS app_meta (
        key text PRIMARY KEY,
        value text NOT NULL
      );
    `);

    const done = new Map(
      (await raw.rows<{ name: string; checksum: string }>('SELECT name, checksum FROM app_migrations')).map((r) => [
        r.name,
        r.checksum,
      ]),
    );

    const applied: string[] = [];
    for (const file of files) {
      const text = readFileSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ dir, file), 'utf8');
      const sum = checksum(text);
      const previous = done.get(file);
      if (previous) {
        if (previous !== sum) {
          throw new Error(
            `Migration ${file} changed after it was applied. Never edit an applied migration: ` +
              `add a new numbered file instead. (In local development with the embedded database, ` +
              `delete the .data/pglite folder to start over.)`,
          );
        }
        continue;
      }
      await raw.exec(`BEGIN;\n${text}\n;COMMIT;`).catch(async (error) => {
        await raw.exec('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`, { cause: error });
      });
      await raw.rows('INSERT INTO app_migrations (name, checksum) VALUES ($1, $2)', [file, sum]);
      applied.push(file);
    }

    await raw.exec(readFileSync(path.join(dir, 'post.sql'), 'utf8'));
    const mode = await raw.rows<{ value: string }>(`SELECT value FROM app_meta WHERE key = 'rls_mode'`);
    return { applied, rlsMode: mode[0]?.value === 'role' ? 'role' : 'off' };
  } finally {
    if (opts.lock) await raw.exec('SELECT pg_advisory_unlock(727274001)').catch(() => undefined);
  }
}
