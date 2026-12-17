/**
 * Review (correctness, money/B6): when Higgsfield's estimate for the exact request is above the
 * price that was reserved, the step is refused with "request it again to reserve the new
 * price" — but asking again reserves the same (published list) price again, so the step can
 * never be made.
 *
 * Steps with inputs (keyframes and side views, portrait sets, every clip) are quoted at the
 * published rate when they are reserved (`quote` without a prepared request: the inputs are not
 * uploaded just to get a price). The job then asks `/estimate` for the exact request and refuses
 * to send when that is higher (`submitStep`: closeUnsent 'missing_quote'). Nothing carries the
 * higher estimate into the next reservation, and the next attempt is quoted at the published
 * rate again. A stale list price (Higgsfield changes prices; account prices differ) therefore
 * blocks every keyframe and every clip for good; only a deploy-time price override helps.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPresenterVersion,
  getRealisticLook,
  listPresenterGenerations,
  pickLookFront,
  requestLookCandidates,
  requestLookViews,
  setPresenterProviderOverrides,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { png, sendBytes, sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { setupMondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel, settleJobs } from '../creative/presenter-helpers';

const HOSTS = ['api.higgsfield.ai', 'cdn.higgsfield.ai', 'storage.higgsfield.test'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(3);
});
afterAll(async () => {
  await server.close();
});

describe('review: a Higgsfield estimate above the list price', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => setPresenterProviderOverrides(null));

  it('asking again reserves the new price and makes the keyframe, instead of refusing for good', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    let seq = 0;
    const accept = (res: Parameters<Parameters<FakeServer['on']>[2]>[1]) => {
      seq++;
      const id = `9417a243-e457-4075-895b-b68f3cda${String(seq).padStart(4, '0')}`;
      sendJson(res, 200, { status: 'queued', request_id: id });
    };
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => accept(res));
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) =>
      sendJson(res, 200, { status: 'completed', request_id: req.path.split('/')[2], images: [1, 2, 3, 4].map((n) => ({ url: `https://cdn.higgsfield.ai/out/${n}.png` })) }),
    );
    server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));
    server.on('DELETE', /^\/requests\/[0-9a-f-]+$/, (_req, res) => sendJson(res, 200, {}));
    let uploads = 0;
    server.on('POST', '/files/generate-upload-url', (_req, res) => {
      uploads++;
      sendJson(res, 200, { public_url: `https://cdn.higgsfield.ai/input/${uploads}.png`, upload_url: `https://storage.higgsfield.test/put/${uploads}`, upload_headers: { 'Content-Type': 'image/png' } });
    });
    server.on('PUT', /^\/put\/\d+$/, (_req, res) => {
      res.writeHead(200);
      res.end();
    });
    // Higgsfield's price for this account is above the built-in list price ($0.0057 → 1 cent).
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/image-to-image', (_req, res) => sendJson(res, 200, { usd: '0.0123' }));
    const keyframePosts: FakeRequest[] = [];
    server.on('POST', '/higgsfield-ai/soul/v2/image-to-image', (req, res) => {
      keyframePosts.push(req);
      accept(res);
    });

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with Higgsfield' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    await requestLookCandidates(m.ctx, draft.id);
    await settleJobs(m);
    const look = await getRealisticLook(m.ctx, draft.id);
    await pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId);

    // First try: reserved at the list price, refused by the exact estimate. Nothing sent: fine.
    await requestLookViews(m.ctx, draft.id, { views: ['close_up'] });
    await settleJobs(m);
    const first = (await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id, purpose: 'keyframe' }))[0]!;
    expect(first).toMatchObject({ status: 'failed', quotedMinor: 1 });
    expect(first.error).toContain('request it again to reserve the new price');

    // The owner does exactly that.
    await requestLookViews(m.ctx, draft.id, { views: ['close_up'], again: true });
    await settleJobs(m);
    const second = (await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id, purpose: 'keyframe' }))[0]!;
    expect(second.id).not.toBe(first.id);
    // The new attempt holds the new price (2 cents) and is sent.
    expect(second.quotedMinor).toBeGreaterThanOrEqual(2);
    expect(keyframePosts).toHaveLength(1);
  }, 180_000);
});
