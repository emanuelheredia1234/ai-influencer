/**
 * A live presenter service is never paid on the simulated likeness check (review S2), the model
 * check is asked about minors as well as real people (S1), a look text may name only the
 * presenter (N2), and a paid result on an output host the app does not know yet waits for the
 * owner instead of being thrown away (N1). Live services run against a local fake HTTP server.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations } from '@/db/schema';
import { listAttention } from '@/server/core';
import {
  createPresenterVersion,
  getPresenterGeneration,
  listLookOptions,
  listPresenterGenerations,
  requestLookCandidates,
  setPresenterProviderOverrides,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { png, sendBytes, sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap } from './helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel, settleJobs } from './presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'api.higgsfield.ai', 'cdn.higgsfield.ai', 'files.example-cdn.net'];
const XAI_KEY = 'xai-test-key-0123456789abcdef';
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(9);
});
afterAll(async () => {
  await server.close();
});

function xaiCandidates(): FakeRequest[] {
  const posts: FakeRequest[] = [];
  server.on('POST', '/v1/images/generations', (req, res) => {
    posts.push(req);
    sendJson(res, 200, { request_id: `img-${posts.length}` });
  });
  server.on('GET', /^\/v1\/images\/img-\d+$/, (req, res) => sendJson(res, 202, { status: 'pending', request_id: req.path.split('/').pop() }));
  return posts;
}

describe('creative: the likeness check before a live presenter service is paid', () => {
  useTestDb({ postgres: true });
  beforeEach(() => server.reset());
  afterEach(() => {
    setPresenterProviderOverrides(null);
    delete process.env.HIGGSFIELD_OUTPUT_HOSTS;
  });

  it('with a live key and no model key, only the simulated look is offered and a live look is refused', async () => {
    const m = await setupMondayMap();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS) });
    const posts = xaiCandidates();
    await saveCredential(m.ctx, 'xai', XAI_KEY);

    const options = await listLookOptions(m.ctx);
    expect(options.choices).toEqual(['simulator']);
    expect(options.options.find((o) => o.id === 'xai')).toMatchObject({ available: false, note: expect.stringContaining('language model') });

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
    await expect(startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({
      code: 'likeness_check_unavailable',
    });
    // The simulated look stays possible: nothing real is made there.
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    expect(posts).toHaveLength(0);
  }, 120_000);

  it('a paid look step is refused, and a step already reserved is never sent, once the model check would be simulated', async () => {
    const m = await setupMondayMap();
    const posts = xaiCandidates();
    await saveCredential(m.ctx, 'xai', XAI_KEY);
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const reserved = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;

    // The model key goes away (here: the stand-in) before the job runs.
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS) });
    await expect(requestLookCandidates(m.ctx, draft.id)).rejects.toMatchObject({ code: 'likeness_check_unavailable' });
    await drainAll(m.ctx, m.clock);
    const after = (await getPresenterGeneration(m.ctx, reserved.id))!;
    expect(after).toMatchObject({ status: 'cancelled', submitStartedAt: null });
    expect(after.error).toContain('likeness check');
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, reserved.costReservationId!)).limit(1));
    expect(reservation!.status).toBe('released');
    expect(posts).toHaveLength(0);
  }, 120_000);

  it('the model check is asked about minors too, and its answer refuses the look', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', XAI_KEY);
    const asked: { texts: string[]; kinds: string[] }[] = [];
    setPresenterProviderOverrides({
      fetch: server.mappedFetch(HOSTS),
      likenessModel: (input) => {
        asked.push({ texts: input.texts, kinds: input.kinds });
        return { namesRealPerson: false, describesMinor: true, spans: [{ text: 'youthful look', reason: 'Reads as someone under 18.' }] };
      },
    });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
    await expect(
      startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: 'Adult woman, very youthful look, dark bob', styleLine: STYLE_LINE, voice: null }),
    ).rejects.toMatchObject({ code: 'minor_reference', message: expect.stringContaining('under 18') });
    expect(asked).toEqual([{ texts: ['Adult woman, very youthful look, dark bob', STYLE_LINE], kinds: ['appearance', 'style'] }]);
  }, 120_000);

  it('a look text may name only the presenter: a workspace named after a real person does not let the name in', async () => {
    const m = await setupMondayMap({ name: 'Keira Knightly' });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Realistic look' });
    await expect(
      startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: 'Adult woman, Keira Knightly, long dark hair', styleLine: STYLE_LINE, voice: null }),
    ).rejects.toMatchObject({ code: 'real_person_reference' });
    // The presenter's own name is fine.
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: 'Nora, adult woman in her thirties, long dark hair', styleLine: STYLE_LINE, voice: null });
  }, 120_000);

  it('a paid result on an unknown output host waits for the owner, and is collected once the host is allowed', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { status: 'queued', request_id: '9417a243-e457-4075-895b-b68f3cda7701' }));
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) =>
      sendJson(res, 200, { status: 'completed', request_id: req.path.split('/')[2], images: [1, 2, 3, 4].map((n) => ({ url: `https://files.example-cdn.net/out/${n}.png` })) }),
    );
    const downloads: FakeRequest[] = [];
    server.on('GET', /^\/out\/\d\.png$/, (req, res) => {
      downloads.push(req);
      sendBytes(res, portrait, 'image/png');
    });
    server.on('DELETE', /^\/requests\/[0-9a-f-]+$/, (_req, res) => sendJson(res, 200, {}));

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with Higgsfield' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    await drainAll(m.ctx, m.clock);
    m.clock.advance(5_000);
    await drainAll(m.ctx, m.clock);

    // Not fetched from a host Higgsfield is not known to use; kept, with its money reserved.
    const held = (await getPresenterGeneration(m.ctx, g.id))!;
    expect(held).toMatchObject({ status: 'submitted', actualMinor: null });
    expect(downloads).toHaveLength(0);
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, g.costReservationId!)).limit(1));
    expect(reservation!.status).toBe('active');
    const item = (await listAttention(m.ctx)).find((a) => a.code === 'presenter_output_host');
    expect(item?.body).toContain('files.example-cdn.net');
    expect(item?.body).toContain('HIGGSFIELD_OUTPUT_HOSTS');

    // The owner allows the host (no deploy): the next check collects the result.
    process.env.HIGGSFIELD_OUTPUT_HOSTS = 'files.example-cdn.net';
    await settleJobs(m, { stepMs: 10 * 60_000 });
    const done = (await getPresenterGeneration(m.ctx, g.id))!;
    expect(done).toMatchObject({ status: 'succeeded', costBasis: 'quoted' });
    expect(done.outputAssetIds).toHaveLength(4);
    expect((await listAttention(m.ctx)).some((a) => a.code === 'presenter_output_host')).toBe(false);
  }, 120_000);

  it('a result on an unknown host that is never allowed ends as made but unusable once the provider stops keeping it', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { status: 'queued', request_id: '9417a243-e457-4075-895b-b68f3cda7702' }));
    const keptUntil = new Date(m.clock.now().getTime() + 60 * 60_000).toISOString();
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) =>
      sendJson(res, 200, { status: 'completed', request_id: req.path.split('/')[2], expires_at: keptUntil, images: [{ url: 'https://files.example-cdn.net/out/1.png' }] }),
    );
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with Higgsfield' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    await settleJobs(m, { stepMs: 10 * 60_000 });
    const closed = (await getPresenterGeneration(m.ctx, g.id))!;
    expect(closed).toMatchObject({ status: 'failed', costBasis: 'quoted', actualMinor: 3 });
    expect(closed.error).toContain('never allowed');
    expect(await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id, status: ['submitted'] })).toEqual([]);
  }, 120_000);
});
