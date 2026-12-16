/**
 * Review (docs vs code): every environment variable the server reads should be documented.
 * - README "Environment variables" lacks LLM_PRICE_OVERRIDES (src/server/providers/llm/pricing.ts,
 *   named to the owner in a model-cost warning) and RLS_MODE (src/db/client.ts: `RLS_MODE=off`
 *   turns row-level security off).
 * - ARCHITECTURE §14 (the contract) lacks UPLOAD_POST_WEBHOOK_SECRET (without it
 *   /api/webhooks/upload-post answers 503) and WORKER_MAX_IDLE_MS, which README and .env.example list.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

const IGNORED = new Set(['NODE_ENV', 'VITEST', 'NEXT_RUNTIME', 'NEXT_PHASE', 'MIGRATIONS_DIR']);

function readVars(): string[] {
  const found = new Set<string>();
  for (const file of walk(path.join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\bread\('([A-Z][A-Z0-9_]+)'\)|\bflag\('([A-Z][A-Z0-9_]+)'/g)) {
      const name = m[1] ?? m[2] ?? m[3]!;
      if (!IGNORED.has(name) && !name.startsWith('REPLIT_')) found.add(name);
    }
  }
  return [...found].sort();
}

describe('environment variables are documented', () => {
  it('README lists every variable the server reads', () => {
    const readme = read('README.md');
    expect(readVars().filter((v) => !readme.includes(`\`${v}\``))).toEqual([]);
  });

  it('ARCHITECTURE §14 lists every variable README documents', () => {
    const arch = read('docs/ARCHITECTURE.md');
    const section = arch.slice(arch.indexOf('## 14. Environment'), arch.indexOf('## 15.'));
    const readme = read('README.md');
    const documented = [...readme.matchAll(/^\| `([A-Z_]+)`/gm)].map((m) => m[1]!);
    expect(documented.filter((v) => !section.includes(v))).toEqual([]);
  });
});
