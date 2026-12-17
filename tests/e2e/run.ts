/**
 * End-to-end harness. Run with `npm run test:e2e` (optionally followed by a word that the
 * spec file names must contain, e.g. `npm run test:e2e -- shell`).
 *
 * Every spec runs in a phase of its own, with its own app on a free port and its own throwaway
 * embedded database and storage folder under the system temp directory: each spec registers
 * the first account of a fresh database (only the first account may register). `demo.e2e.ts`
 * gets a server started with SEED_DEMO=true (it needs the sample workspaces; the harness sets
 * E2E_SEED_DEMO=1 for it); every other spec a server without the demo seed.
 *
 * One Chromium serves every phase. It prints a PASS or FAIL line per spec, stops each server
 * and exits non-zero on any failure. Nothing real is contacted: no database server, no
 * provider keys; the demo seed uses simulators only.
 *
 * Environment:
 *   E2E_PORT          use this port instead of a free one
 *   E2E_SERVER=start  run `next start` against an existing build instead of `next dev`
 *   E2E_SPEC_TIMEOUT  seconds one spec may take (default 300; a spec may export a larger
 *                     `timeoutSeconds`)
 *   E2E_SEED_DEMO=0   skip demo.e2e.ts (default: it runs whenever it is selected)
 *   E2E_KEEP=1        keep the temp folder (database, storage, server log) for inspection
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import type { E2ESpec } from './types';

const root = process.cwd();
const specDir = path.join(root, 'tests', 'e2e');

/** Fixed, test-only key. It protects nothing: the database it is used with is deleted afterwards. */
const TEST_APP_SECRET = 'e2e-only-app-secret-e2e-only-app-secret-0001';

const READY_TIMEOUT_MS = 240_000;

/** The spec whose server is started with the demo seed. */
const DEMO_SPEC = 'demo.e2e.ts';

interface Phase {
  label: string;
  specs: string[];
  /** Start this phase's server with SEED_DEMO=true. */
  seedDemo: boolean;
}
const STOP_TIMEOUT_MS = 8_000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('No free port found.'))));
    });
  });
}

/** The environment of the app under test: the caller's, minus anything that could reach a real service. */
function serverEnv(port: number, baseUrl: string, dataDir: string, seedDemo: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      /^(DATABASE_URL|TEST_DATABASE_URL|ALLOW_SIGNUP|APP_ALLOWED_ORIGINS|NODE_ENV|RLS_MODE)$/.test(name) ||
      /^(REPL_|REPLIT_|STRIPE_|ANTHROPIC_|GEMINI_|UPLOAD_POST_|RESEND_|EMAIL_|LLM_|XAI_|HIGGSFIELD_|PRESENTER_VIDEO_)/.test(name)
    ) {
      delete env[name];
    }
  }
  return {
    ...env,
    PORT: String(port),
    APP_URL: baseUrl,
    APP_SECRET: TEST_APP_SECRET,
    PGLITE_DIR: path.join(dataDir, 'pglite'),
    STORAGE_DIR: path.join(dataDir, 'storage'),
    STORAGE_DRIVER: 'fs',
    SEED_DEMO: seedDemo ? 'true' : 'false',
    AUTO_MIGRATE: 'true',
    RUN_WORKER: 'true',
    LLM_PROVIDER: 'simulator',
    EMAIL_PROVIDER: 'log',
    NEXT_TELEMETRY_DISABLED: '1',
  };
}

interface RunningServer {
  child: ChildProcess;
  /** Everything the server printed, for the failure report. */
  output: () => string;
  exited: () => boolean;
}

function startServer(port: number, env: NodeJS.ProcessEnv, logFile: string): RunningServer {
  const mode = process.env.E2E_SERVER === 'start' ? 'start' : 'dev';
  if (mode === 'start' && !existsSync(path.join(root, '.next', 'BUILD_ID'))) {
    throw new Error('E2E_SERVER=start needs a production build. Run `npm run build` first, or leave E2E_SERVER unset.');
  }
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  // Started directly with node (no npm or shell in between) and as the leader of its own
  // process group, so the PID we hold is the server's and stopping it takes its children too.
  const child = spawn(process.execPath, [nextBin, mode, '-H', '127.0.0.1', '-p', String(port)], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  let exited = false;
  const collect = (chunk: Buffer) => {
    output += chunk.toString('utf8');
    if (output.length > 400_000) output = output.slice(-200_000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  child.once('exit', () => {
    exited = true;
    try {
      writeFileSync(logFile, output);
    } catch {
      /* the temp folder may already be gone */
    }
  });
  return { child, output: () => output, exited: () => exited };
}

async function waitUntilReady(baseUrl: string, server: RunningServer): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let last = 'no answer yet';
  while (Date.now() < deadline) {
    if (server.exited()) throw new Error(`The server stopped before it was ready.\n${tail(server.output())}`);
    try {
      const response = await fetch(`${baseUrl}/api/health?deep=1`, { signal: AbortSignal.timeout(20_000) });
      const body = (await response.json()) as { ok?: boolean; database?: { reachable?: boolean } };
      if (response.ok && body.ok && body.database?.reachable) return;
      last = `HTTP ${response.status} ${JSON.stringify(body)}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`The server was not ready after ${READY_TIMEOUT_MS / 1000} s (${last}).\n${tail(server.output())}`);
}

/** True while any process of the group led by `pid` is still alive. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return done();
}

/**
 * Stop the server we started, by its PID. `next dev` runs the actual server in a child
 * process; both are in the process group this harness created, so the signal goes to the
 * group, and the harness waits until every process in it is gone.
 */
async function stopServer(server: RunningServer | null): Promise<void> {
  const pid = server?.child.pid;
  if (!server || pid === undefined) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      try {
        process.kill(pid, name);
      } catch {
        /* already gone */
      }
    }
  };
  const gone = () => server.exited() && !groupAlive(pid);
  if (gone()) return;
  signal('SIGTERM');
  if (await waitFor(gone, STOP_TIMEOUT_MS)) return;
  signal('SIGKILL');
  await waitFor(gone, 3_000);
}

function tail(text: string, lines = 40): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}

/*
 * `next dev` writes a block of its own into AGENTS.md at the project root (the `agentRules`
 * option of next.config, on by default). A test run should leave the working tree as it found
 * it, so when that file did not exist before the run and holds nothing but Next's block
 * afterwards, it is removed again. A file that was already there is never touched.
 */
const agentsFile = path.join(root, 'AGENTS.md');

function removeGeneratedAgentsFile(existedBefore: boolean): void {
  if (existedBefore || !existsSync(agentsFile)) return;
  const text = readFileSync(agentsFile, 'utf8');
  const withoutNextBlocks = text.replace(/<!-- BEGIN:nextjs-[\w-]+ -->[\s\S]*?<!-- END:nextjs-[\w-]+ -->/g, '').trim();
  if (withoutNextBlocks === '') rmSync(agentsFile);
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s.`)), ms);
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

async function main(): Promise<number> {
  if (!existsSync(path.join(root, 'package.json')) || !existsSync(specDir)) {
    console.error('Run this from the project root: npm run test:e2e');
    return 2;
  }
  const filters = process.argv.slice(2);
  const specs = readdirSync(specDir)
    .filter((name) => name.endsWith('.e2e.ts'))
    .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
    .sort();
  if (specs.length === 0) {
    console.error(filters.length ? `No spec matches: ${filters.join(', ')}` : 'No *.e2e.ts spec found in tests/e2e.');
    return 2;
  }

  const specTimeoutMs = Math.max(10, Number(process.env.E2E_SPEC_TIMEOUT) || 300) * 1000;
  const phases: Phase[] = specs
    .filter((name) => !(name === DEMO_SPEC && process.env.E2E_SEED_DEMO === '0'))
    .map((name) => ({ label: name.replace(/\.e2e\.ts$/, ''), specs: [name], seedDemo: name === DEMO_SPEC }));
  const total = phases.reduce((n, phase) => n + phase.specs.length, 0);
  if (total === 0) {
    console.error('The only selected spec is demo.e2e.ts, which E2E_SEED_DEMO=0 skips.');
    return 2;
  }
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-'));
  const agentsFileExisted = existsSync(agentsFile);
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  let failures = 0;

  const cleanUp = async () => {
    await browser?.close().catch(() => undefined);
    browser = null;
    await stopServer(server);
    server = null;
    removeGeneratedAgentsFile(agentsFileExisted);
    if (process.env.E2E_KEEP === '1') console.log(`Kept ${dataRoot}`);
    else rmSync(dataRoot, { recursive: true, force: true });
  };
  let interrupted = false;
  const onSignal = () => {
    if (interrupted) return;
    interrupted = true;
    void cleanUp().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    for (const phase of phases) {
      const dataDir = path.join(dataRoot, phase.label);
      mkdirSync(dataDir, { recursive: true });
      const port = Number(process.env.E2E_PORT) || (await freePort());
      const baseUrl = `http://127.0.0.1:${port}`;
      // demo.e2e.ts checks this switch: it runs only against a server that seeds the samples.
      if (phase.seedDemo) process.env.E2E_SEED_DEMO = '1';
      else delete process.env.E2E_SEED_DEMO;
      try {
        console.log(`[${phase.label}] Starting the app on ${baseUrl}${phase.seedDemo ? ' with the demo seed' : ''} (data in ${dataDir})`);
        server = startServer(port, serverEnv(port, baseUrl, dataDir, phase.seedDemo), path.join(dataDir, 'server.log'));
        await waitUntilReady(baseUrl, server);
        console.log(`[${phase.label}] Server ready (PID ${server.child.pid}). Running ${phase.specs.length} spec${phase.specs.length === 1 ? '' : 's'}.`);

        browser ??= await chromium.launch();
        let phaseFailures = 0;
        for (const name of phase.specs) {
          const started = Date.now();
          const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
          try {
            const loaded = (await import(pathToFileURL(path.join(specDir, name)).href)) as { default?: unknown; timeoutSeconds?: unknown };
            if (typeof loaded.default !== 'function') throw new Error('The spec has no default export function.');
            // A spec that waits on background jobs may ask for more time (never less than E2E_SPEC_TIMEOUT).
            const own = typeof loaded.timeoutSeconds === 'number' ? loaded.timeoutSeconds * 1000 : 0;
            await withTimeout((loaded.default as E2ESpec)({ baseUrl, browser }), Math.max(specTimeoutMs, own), name);
            console.log(`PASS ${name} (${seconds()})`);
          } catch (error) {
            phaseFailures += 1;
            console.log(`FAIL ${name} (${seconds()})`);
            console.log(`  ${(error instanceof Error ? (error.stack ?? error.message) : String(error)).split('\n').join('\n  ')}`);
          }
        }
        failures += phaseFailures;
        if (phaseFailures > 0) console.log(`\n[${phase.label}] Last server output:\n${tail(server.output())}`);
      } catch (error) {
        failures += 1;
        console.error(`FAIL harness (${phase.label}): ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await stopServer(server);
        server = null;
      }
    }
  } finally {
    await cleanUp();
  }

  console.log(failures === 0 ? `\n${total} of ${total} specs passed.` : `\n${failures} of ${total} specs failed.`);
  return failures === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
