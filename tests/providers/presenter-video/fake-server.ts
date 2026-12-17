/**
 * A local fake HTTP server standing in for xAI, Higgsfield, their CDNs and storage. It listens on
 * 127.0.0.1 only. `mappedFetch` sends requests for the named https hosts to it, so the adapters
 * run with their real base URLs and their real host allowlists; nothing reaches the network.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createCanvas } from '@napi-rs/canvas';
import { sha256Hex } from '@/lib/crypto';
import type { IdentityHandle, MediaInput } from '@/server/providers/presenter-video';
import { PROMPT_TEMPLATE, buildWav, defaultIdentityModels } from '@/server/providers/presenter-video';

export interface FakeRequest {
  method: string;
  /** Path without the query. */
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  /** The host the client meant (before mapping). */
  host: string;
  body: Buffer;
  json: unknown;
}

export type FakeHandler = (req: FakeRequest, res: http.ServerResponse) => void | Promise<void>;

interface Route {
  method: string;
  path: string | RegExp;
  handler: FakeHandler;
}

export interface FakeServer {
  origin: string;
  requests: FakeRequest[];
  on(method: string, path: string | RegExp, handler: FakeHandler): void;
  reset(): void;
  close(): Promise<void>;
  /** fetch that sends the given https hosts to this server. */
  mappedFetch(hosts: readonly string[]): typeof fetch;
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

export function sendBytes(res: http.ServerResponse, bytes: Uint8Array, contentType: string, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': contentType, 'content-length': String(bytes.byteLength), ...headers });
  res.end(Buffer.from(bytes));
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeServer(): Promise<FakeServer> {
  let routes: Route[] = [];
  const requests: FakeRequest[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake.local');
      const body = Buffer.concat(chunks);
      let json: unknown = null;
      try {
        json = body.length ? JSON.parse(body.toString('utf8')) : null;
      } catch {
        json = null;
      }
      const fake: FakeRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        host: String(req.headers['x-fake-host'] ?? 'local'),
        body,
        json,
      };
      requests.push(fake);
      const route = [...routes].reverse().find((r) => r.method === fake.method && (typeof r.path === 'string' ? r.path === fake.path : r.path.test(fake.path)));
      if (!route) return sendJson(res, 404, { detail: `no fake route for ${fake.method} ${fake.path}` });
      Promise.resolve(route.handler(fake, res)).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { detail: 'fake handler failed' });
      });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    requests,
    on(method, path, handler) {
      routes.push({ method, path, handler });
    },
    reset() {
      routes = [];
      requests.length = 0;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    mappedFetch(hosts) {
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw);
        if (url.protocol === 'https:' && hosts.includes(url.hostname)) {
          const headers = new Headers(init?.headers);
          headers.set('x-fake-host', url.hostname);
          return fetch(`${origin}${url.pathname}${url.search}`, { ...init, headers });
        }
        if (url.origin === origin) return fetch(input, init);
        // Never the real network: anything else fails like an unknown host.
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${url.hostname}`), { code: 'ENOTFOUND' }) });
      }) as typeof fetch;
    },
  };
}

/* ───────────── fixtures ───────────── */

/** A small real PNG; `seed` changes its colour (and so its bytes). */
export async function png(seed: number): Promise<Uint8Array> {
  const canvas = createCanvas(8, 12);
  const g = canvas.getContext('2d');
  g.fillStyle = `rgb(${(seed * 37) % 255}, ${(seed * 91) % 255}, ${(seed * 53) % 255})`;
  g.fillRect(0, 0, 8, 12);
  return new Uint8Array(await canvas.encode('png'));
}

export function mediaInput(assetId: string, bytes: Uint8Array, mime: MediaInput['mime'] = 'image/png'): MediaInput {
  return { assetId, sha256: sha256Hex(bytes), mime, bytes };
}

/** One second of 48 kHz mono 16-bit tone, as our TTS would return. */
export function voiceWav(ms = 1_000): Uint8Array {
  const samples = new Int16Array(Math.round((ms / 1000) * 48_000));
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / 48_000) * 8000);
  return buildWav(samples, 48_000, 1);
}

export interface IdentityFixture {
  identity: IdentityHandle;
  front: MediaInput;
  side: MediaInput;
  closeUp: MediaInput;
  medium: MediaInput;
}

export async function identityFixture(provider: IdentityHandle['provider']): Promise<IdentityFixture> {
  const front = mediaInput('ast_front', await png(1));
  const side = mediaInput('ast_side', await png(2));
  const closeUp = mediaInput('ast_kf_close', await png(3));
  const medium = mediaInput('ast_kf_medium', await png(4));
  const identity: IdentityHandle = {
    v: 1,
    mode: 'realistic',
    provider,
    models: defaultIdentityModels(provider),
    identity: provider === 'simulator' ? { kind: 'simulated' } : { kind: 'reference_set' },
    references: [
      { assetId: front.assetId, sha256: front.sha256, role: 'front' },
      { assetId: side.assetId, sha256: side.sha256, role: 'side' },
    ],
    keyframes: { close_up: { assetId: closeUp.assetId, sha256: closeUp.sha256 }, medium: { assetId: medium.assetId, sha256: medium.sha256 } },
    voice:
      provider === 'simulator'
        ? { kind: 'preset', provider: 'simulator', voiceId: 'sim-calm', language: 'en', speed: 1 }
        : { kind: 'preset', provider: 'xai', voiceId: 'eve', language: 'en', speed: 1 },
    ...(provider === 'higgsfield' ? { seed: 271_828 } : {}),
    appearance: 'adult woman in her thirties, dark bob, green sweater',
    styleLine: 'daylight desk, soft window light',
    promptTemplate: { version: PROMPT_TEMPLATE.version, sha256: PROMPT_TEMPLATE.sha256 },
    resolution: '720p',
    aspectRatio: '9:16',
    provenance: { generationIds: ['pgen_front', 'pgen_side'] },
  };
  return { identity, front, side, closeUp, medium };
}

export const ALLOWED = ['Nora', 'Monday Map'];
