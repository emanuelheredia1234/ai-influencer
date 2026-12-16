import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { workersDir } from '@/server/media';
import { WORKER_ENTRIES, WORKER_OUT_DIR, type WorkerManifest } from '@/server/media/workers/build';

const REBUILD = 'Rebuild the workers with "npx tsx src/server/media/workers/build.ts" and commit the result.';
const root = process.cwd();
const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const manifest = JSON.parse(readFileSync(path.join(root, WORKER_OUT_DIR, 'manifest.json'), 'utf8')) as WorkerManifest;

describe('built worker files', () => {
  it('are found where the library looks for them', () => {
    expect(workersDir()).toBe(path.join(root, WORKER_OUT_DIR));
    for (const name of Object.keys(WORKER_ENTRIES)) expect(existsSync(path.join(workersDir(), `${name}.mjs`)), name).toBe(true);
  });

  it('were built from the current sources', () => {
    const stale = Object.entries(manifest.inputs)
      .filter(([file, hash]) => !existsSync(path.join(root, file)) || sha256(path.join(root, file)) !== hash)
      .map(([file]) => file);
    expect(stale, `These sources changed after the last build. ${REBUILD}`).toEqual([]);
    for (const source of Object.values(WORKER_ENTRIES)) expect(Object.keys(manifest.inputs), REBUILD).toContain(source);
  });

  it('have not been edited by hand', () => {
    for (const [file, hash] of Object.entries(manifest.outputs)) {
      expect(sha256(path.join(root, WORKER_OUT_DIR, file)), `${file} does not match its manifest. ${REBUILD}`).toBe(hash);
    }
  });

  it('import only Node built-ins and the four packages they load from node_modules', () => {
    const allowed = /^(node:[a-z_/]+|@napi-rs\/canvas|pdfjs-dist(\/[\w./-]+)?|mammoth|cheerio)$/;
    for (const file of Object.keys(manifest.outputs)) {
      const code = readFileSync(path.join(root, WORKER_OUT_DIR, file), 'utf8');
      const specifiers = [...code.matchAll(/\bfrom\s+"([^"]+)"|\bimport\s*\(\s*"([^"]+)"\s*\)|\bimport\s+"([^"]+)"/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
      expect(specifiers.length, file).toBeGreaterThan(0);
      for (const specifier of specifiers) expect(specifier, `${file} imports ${specifier}`).toMatch(allowed);
    }
  });
});
