/**
 * Regenerates migrations/0001_init.sql from the Drizzle schema.
 *
 * Use this only until the first production deploy. Once a database has applied 0001, never
 * edit it again: add a new numbered migration file by hand (the migrator refuses a changed
 * checksum).
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const ddl = execFileSync('npx', ['drizzle-kit', 'export', '--config', 'drizzle.config.ts'], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 64 * 1024 * 1024,
});

if (!ddl.includes('CREATE TABLE')) {
  console.error('drizzle-kit export produced no tables.');
  process.exit(1);
}

const header = `-- Generated from src/db/schema by \`npm run db:generate\`. Do not edit by hand.\n-- Row-level policies are applied separately by migrations/post.sql.\n\n`;
const out = path.join(root, 'migrations', '0001_init.sql');
writeFileSync(out, header + ddl.trim() + '\n');
console.log(`Wrote ${path.relative(root, out)} (${ddl.split('\n').length} lines).`);
