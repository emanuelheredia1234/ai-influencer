/**
 * Review (idempotency, money): a paid look step asked for twice must not be paid for twice.
 *
 * `requestLookCandidates` (and `requestLookPortraitSet`, `requestLookTraining`, which share
 * `queueLookStep`) always reserves and queues a NEW attempt: no check for a generation of the
 * same output that is still reserved, being sent, or running, and none for one whose outcome is
 * unknown. A double click, a second tab or a retried server action POST therefore makes a
 * second paid request (a Soul ID training is $2.50 each). Only the UI hides the button while a
 * step runs. Compare `requestLookViews` (skips a view that is made or being made unless
 * `again`) and clips (`planPresenterRender` refuses while an attempt's outcome is unknown:
 * "Resolve it first, so it is never paid for twice"). Conventions: insert-or-find for anything
 * retryable; never pay twice after an unknown outcome.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getBudgetSummary } from '@/server/core';
import {
  createPresenterVersion,
  getPresenterGeneration,
  getRealisticLook,
  listPresenterGenerations,
  pickLookFront,
  requestLookCandidates,
  requestLookTraining,
  setPresenterGenerationTestHooks,
  setPresenterProviderOverrides,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { png, sendBytes, sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap, type MondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel, settleJobs } from '../creative/presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai'];
let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(5);
});
afterAll(async () => {
  await server.close();
});

function xaiImages(): FakeRequest[] {
  const posts: FakeRequest[] = [];
  server.on('POST', '/v1/images/generations', (req, res) => {
    posts.push(req);
    sendJson(res, 200, { request_id: `img-${posts.length}` });
  });
  server.on('GET', /^\/v1\/images\/img-\d+$/, (req, res) => sendJson(res, 202, { status: 'pending', request_id: req.path.split('/').pop() }));
  server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));
  return posts;
}

async function xaiLook(m: MondayMap) {
  await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
  const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
  await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
  return draft;
}

describe('review: a look step asked for twice is paid for once', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => {
    setPresenterGenerationTestHooks(null);
    setPresenterProviderOverrides(null);
  });

  it('a second "make candidate faces" while the first is still on its way reserves and sends nothing new', async () => {
    const m = await setupMondayMap();
    const posts = xaiImages();
    const draft = await xaiLook(m);
    const before = (await getBudgetSummary(m.ctx))!;

    const first = await requestLookCandidates(m.ctx, draft.id);
    // The owner clicks again (or the browser retries the action) before the first one is done.
    const second = await requestLookCandidates(m.ctx, draft.id);
    await drainAll(m.ctx, m.clock);

    const made = await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id, purpose: 'candidates' });
    expect(first.generations).toHaveLength(1);
    expect(made).toHaveLength(1);
    expect(second.generations.every((g) => g.id === first.generations[0]!.id)).toBe(true);
    expect(posts).toHaveLength(1);
    // One reservation: 4 images at $0.04 with the 25 % margin = 20 cents.
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 20);
  }, 120_000);

  it('a new attempt is refused while an earlier one may exist at the provider (unknown outcome), as for clips', async () => {
    const m = await setupMondayMap();
    const posts = xaiImages();
    const draft = await xaiLook(m);
    const first = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    // Sent, and the answer is lost: xAI has no idempotency, so the outcome is unknown.
    setPresenterGenerationTestHooks({
      afterSubmit: () => {
        throw new Error('The worker stopped before it recorded the answer.');
      },
    });
    await drainAll(m.ctx, m.clock);
    setPresenterGenerationTestHooks(null);
    m.clock.advance(31_000);
    await drainAll(m.ctx, m.clock);
    expect((await getPresenterGeneration(m.ctx, first.id))!.status).toBe('unknown');
    expect(posts).toHaveLength(1);

    // Until the owner resolves it, asking again must not pay for the same faces a second time.
    await expect(requestLookCandidates(m.ctx, draft.id)).rejects.toMatchObject({ code: 'presenter_generation_unknown' });
    await drainAll(m.ctx, m.clock);
    expect(posts).toHaveLength(1);
  }, 120_000);

  it('the same trained identity (Soul ID, $2.50 a request) asked for twice is trained once', async () => {
    const m = await setupMondayMap();
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Trained look' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    await requestLookCandidates(m.ctx, draft.id);
    await settleJobs(m);
    const look = await getRealisticLook(m.ctx, draft.id);
    await pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId);
    const kept = look.candidates.map((c) => c.assetId);
    const before = (await getBudgetSummary(m.ctx))!;

    const first = await requestLookTraining(m.ctx, draft.id, { assetIds: kept });
    const again = await requestLookTraining(m.ctx, draft.id, { assetIds: kept });

    const trainings = await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id, purpose: 'training' });
    expect(trainings).toHaveLength(1);
    expect(again.generations.every((g) => g.id === first.generations[0]!.id)).toBe(true);
    // One reservation of $2.50 plus the 25 % shadow margin (the simulator mirrors the live price).
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + first.generations[0]!.quotedMinor);
  }, 120_000);
});
