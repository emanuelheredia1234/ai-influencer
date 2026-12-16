/**
 * Where the media library finds its files at runtime.
 *
 * Every path is built from `process.cwd()` (the project root under `next start`, `tsx` and
 * vitest). `require.resolve` and `import.meta.resolve` do not return file paths inside a
 * Next.js server bundle, so they are never used here.
 */
import path from 'node:path';

function fromEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? path.resolve(value) : undefined;
}

/** Bundled data files: `<cwd>/assets`, or `ASSETS_DIR`. */
export function assetsDir(): string {
  return fromEnv('ASSETS_DIR') ?? path.join(process.cwd(), 'assets');
}

/** Vendored TTF files (see assets/fonts/LICENSES.md). */
export function fontsDir(): string {
  return path.join(assetsDir(), 'fonts');
}

export function mediaAsset(...parts: string[]): string {
  return path.join(assetsDir(), 'media', ...parts);
}

/**
 * Built worker-thread entry files (plain ESM). They import `pdfjs-dist`, `@napi-rs/canvas`,
 * `mammoth` and `cheerio` from `node_modules`, so the directory must sit inside the project tree. It follows
 * `MEDIA_WORKERS_DIR`, not `ASSETS_DIR`: moving data files must not move code.
 */
export function workersDir(): string {
  return fromEnv('MEDIA_WORKERS_DIR') ?? path.join(process.cwd(), 'assets', 'media', 'workers');
}

export function workerFile(name: 'pdf-worker' | 'parse-worker' | 'video-worker'): string {
  return path.join(workersDir(), `${name}.mjs`);
}

/** pdf.js data directories (standard fonts, cmaps, wasm decoders, ICC profiles). */
export function pdfjsDir(): string {
  return fromEnv('PDFJS_DIST_DIR') ?? path.join(process.cwd(), 'node_modules', 'pdfjs-dist');
}
