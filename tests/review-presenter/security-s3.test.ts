/**
 * Review (security, secrets): the Higgsfield key never leaves for another host.
 *
 * The Soul ID calls (training submit, its status poll, the reconcile list) send the legacy
 * `hf-api-key` and `hf-secret` headers next to `Authorization` (higgsfield.ts `legacyAuth`).
 * Every API call uses fetch's default `redirect: 'follow'`. On a cross-origin redirect fetch
 * drops `Authorization`, but it forwards custom headers, so a redirect from the API (a
 * misrouted endpoint, an open redirect, a proxy) hands the full key secret to the redirect
 * target. API calls that carry a secret should not follow redirects at all (`redirect:
 * 'manual'` / 'error'), as the output downloader already does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHiggsfieldPresenterProvider } from '@/server/providers/presenter-video';
import { sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';

const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(async () => {
  await server.close();
});

describe('review: the Higgsfield key secret is never sent to another host', () => {
  it('a redirect answered by the Soul ID status endpoint does not carry hf-secret elsewhere', async () => {
    const port = new URL(server.origin).port;
    // "localhost" is another origin than the fake API's 127.0.0.1: a cross-origin redirect.
    server.on('GET', /^\/v1\/custom-references\/[A-Za-z0-9-]+$/, (_req, res) => {
      res.writeHead(307, { location: `http://localhost:${port}/elsewhere` });
      res.end();
    });
    const elsewhere: FakeRequest[] = [];
    server.on('GET', '/elsewhere', (req, res) => {
      elsewhere.push(req);
      sendJson(res, 200, { id: 'abcdefgh-1234', status: 'in_progress' });
    });
    const provider = createHiggsfieldPresenterProvider({ apiKey: HF_KEY, now: () => new Date(), cost: { currency: 'USD' }, fetch: server.mappedFetch(['api.higgsfield.ai']) });

    await provider.poll({ providerRequestId: 'abcdefgh-1234', op: 'identity_training' }).catch(() => null);

    const leaked = elsewhere.filter((r) => r.headers['hf-secret'] !== undefined || r.headers['hf-api-key'] !== undefined || r.headers.authorization !== undefined);
    expect(leaked.map((r) => ({ host: r.headers.host, hfSecret: r.headers['hf-secret'] ?? null }))).toEqual([]);
  });
});
