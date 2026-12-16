import { spawn } from 'node:child_process';
import { getEngine } from '@/db/client';
import { appSecretSource } from '@/lib/crypto';
import { env } from '@/lib/env';
import { resolveFfmpegPath } from '@/server/media/video/ffmpeg';
import { isWorkerRunning, registeredJobTypes, storageDriverName } from '@/server/core';

// Always answered live: a cached health check would be worse than none.
export const dynamic = 'force-dynamic';

const DATABASE_TIMEOUT_MS = 3_000;
const FFMPEG_TIMEOUT_MS = 3_000;
/** The FFmpeg probe starts a process, so its answer is reused for a while. */
const FFMPEG_CACHE_MS = 60_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

interface DatabaseStatus {
  reachable: boolean;
  engine: 'postgres' | 'pglite' | null;
  /** `role`: Postgres row-level policies are enforced. `off`: scoping is in application code only. */
  rowLevelSecurity: 'role' | 'off' | null;
}

async function checkDatabase(): Promise<DatabaseStatus> {
  try {
    const engine = await withTimeout(getEngine(), DATABASE_TIMEOUT_MS);
    await withTimeout(engine.raw.rows('select 1 as ok'), DATABASE_TIMEOUT_MS);
    return { reachable: true, engine: engine.kind, rowLevelSecurity: engine.rlsMode };
  } catch {
    // The reason can contain a host name or a path: it goes to the server log, not the response.
    return { reachable: false, engine: null, rowLevelSecurity: null };
  }
}

/** True when `<ffmpeg> -version` starts and exits cleanly within the time limit. */
function probeFfmpeg(bin: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (detected: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(detected);
    };
    const child = spawn(bin, ['-version'], { stdio: 'ignore', shell: false });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, FFMPEG_TIMEOUT_MS);
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
}

const probeCache = globalThis as unknown as { __studioFfmpegProbe?: { at: number; path: string; detected: Promise<boolean> } };

function ffmpegDetected(): Promise<boolean> {
  // The same binary the renderer runs: FFMPEG_PATH, else ffmpeg on PATH, else the Nix store.
  const bin = resolveFfmpegPath();
  const cached = probeCache.__studioFfmpegProbe;
  if (cached && cached.path === bin && Date.now() - cached.at < FFMPEG_CACHE_MS) return cached.detected;
  const detected = probeFfmpeg(bin);
  probeCache.__studioFfmpegProbe = { at: Date.now(), path: bin, detected };
  return detected;
}

async function storageDriver(): Promise<string | null> {
  try {
    return await withTimeout(storageDriverName(), DATABASE_TIMEOUT_MS);
  } catch {
    return env.storageDriver ?? null;
  }
}

/**
 * GET /api/health → `{ ok, time }`. Cheap and independent of the database: use it for
 * uptime checks and deployment gates.
 *
 * GET /api/health?deep=1 adds what an operator needs to see that the parts are wired:
 * database, storage, FFmpeg, the job worker and where the app secret comes from. It answers
 * 503 when the database is unreachable. The response holds no secret value, no connection
 * string, no path and no personal data.
 */
export async function GET(request: Request): Promise<Response> {
  const time = new Date().toISOString();
  const deep = new URL(request.url).searchParams.get('deep');
  const headers = { 'Cache-Control': 'no-store' };
  if (deep !== '1' && deep !== 'true') {
    return Response.json({ ok: true, time }, { headers });
  }

  const database = await checkDatabase();
  const [storage, ffmpeg] = await Promise.all([database.reachable ? storageDriver() : (env.storageDriver ?? null), ffmpegDetected()]);

  const body = {
    ok: database.reachable,
    time,
    database,
    storage: { driver: storage },
    ffmpeg: { detected: ffmpeg },
    worker: { running: isWorkerRunning(), enabled: env.runWorker },
    jobs: { registeredTypes: registeredJobTypes().length },
    // Where the secret comes from, never the secret: `env` (APP_SECRET is set), `fallback`
    // (generated and kept in the database), or null (not initialized yet).
    appSecret: { source: appSecretSource() },
  };
  return Response.json(body, { status: database.reachable ? 200 : 503, headers });
}
