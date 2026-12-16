/**
 * Builds the worker-thread entry files.
 *
 *   npx tsx src/server/media/workers/build.ts
 *
 * Why a build step: a worker thread is started from a file path and loaded by plain Node, in
 * every runtime the app has (Next.js server, tsx scripts, vitest). Plain Node cannot load the
 * TypeScript sources, and inside a Next.js server bundle there is no source file to point at.
 * So each entry is bundled into one self-contained ES module under assets/media/workers/ that
 * imports only Node built-ins and four packages from node_modules: `pdfjs-dist`,
 * `@napi-rs/canvas`, `mammoth` and `cheerio`.
 *
 * Run this after changing anything under src/server/media/workers/ (or a file those modules
 * import) and commit the result. tests/media/workers.test.ts fails when the built files are
 * older than their sources.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, version as esbuildVersion } from 'esbuild';

export const WORKER_ENTRIES = {
  'pdf-worker': 'src/server/media/workers/pdf-worker.ts',
  'parse-worker': 'src/server/media/workers/parse-worker.ts',
  'video-worker': 'src/server/media/workers/video-worker.ts',
} as const;

export const WORKER_OUT_DIR = 'assets/media/workers';

export interface WorkerManifest {
  note: string;
  builder: string;
  /** Source file (relative to the project root) → sha256 of its content at build time. */
  inputs: Record<string, string>;
  /** Built file name → sha256. */
  outputs: Record<string, string>;
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

export async function buildWorkers(root = process.cwd()): Promise<WorkerManifest> {
  const outDir = path.join(root, WORKER_OUT_DIR);
  await mkdir(outDir, { recursive: true });
  const result = await build({
    absWorkingDir: root,
    entryPoints: { ...WORKER_ENTRIES },
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    // Loaded from node_modules at runtime: a native addon, a package that finds its own worker
    // and data files relative to itself, and two parsers with large CommonJS dependency trees.
    external: ['pdfjs-dist', '@napi-rs/canvas', 'mammoth', 'cheerio'],
    banner: {
      js: '// Built from src/server/media/workers by build.ts in that directory. Do not edit; rebuild instead.',
    },
    legalComments: 'none',
    charset: 'utf8',
    metafile: true,
    logLevel: 'warning',
  });

  const inputs: Record<string, string> = {};
  for (const file of Object.keys(result.metafile.inputs).sort()) {
    if (file.startsWith('node_modules/') || file.includes(':')) continue;
    inputs[file] = sha256(await readFile(path.join(root, file)));
  }
  const outputs: Record<string, string> = {};
  for (const name of Object.keys(WORKER_ENTRIES).sort()) {
    outputs[`${name}.mjs`] = sha256(await readFile(path.join(outDir, `${name}.mjs`)));
  }
  const manifest: WorkerManifest = {
    note: 'Written by src/server/media/workers/build.ts. Rebuild with: npx tsx src/server/media/workers/build.ts',
    builder: `esbuild ${esbuildVersion}`,
    inputs,
    outputs,
  };
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  buildWorkers()
    .then((manifest) => {
      for (const [file, hash] of Object.entries(manifest.outputs)) {
        console.log(`${WORKER_OUT_DIR}/${file}  ${hash.slice(0, 12)}  (${Object.keys(manifest.inputs).length} source files)`);
      }
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
