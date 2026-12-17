/**
 * Review (money): no paid request is sent after the job learned of a pause.
 *
 * REQUIREMENTS W3 and design §6.4 ("'reserved': assertNotPaused(ctx,'marketing') … then the
 * write-ahead"): marketing work stops on a pause, and the generation job must not start a paid
 * submit once the pause is known. `runPresenterGenerationJob` looks at `isCancelRequested()`
 * once, at the very start, and never again before the write-ahead and the POST.
 *
 * Higgsfield: the free estimate for the exact request runs with the job's signal. When the
 * pause aborts that signal mid-estimate, the abort becomes BlockedError('missing_quote'), which
 * `submitStep` swallows ("the published rate it was reserved at stays the quote"), and the
 * request is written ahead and POSTed anyway, after the pause.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pauseWorkspace, runPendingJobs } from '@/server/core';
import { createPresenterVersion, getPresenterGeneration, requestLookCandidates, setPresenterProviderOverrides, startRealisticLook } from '@/server/creative';
import { runPresenterGenerationJob } from '@/server/creative/presenter-generations';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { sendJson, sleep, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { setupMondayMap, type MondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel } from '../creative/presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'api.higgsfield.ai', 'cdn.higgsfield.ai'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(async () => {
  await server.close();
});

async function higgsfieldCandidates(m: MondayMap) {
  await saveCredential(m.ctx, 'higgsfield', HF_KEY);
  const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with Higgsfield' });
  await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
  return (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
}

describe('review: nothing paid is sent once the workspace is paused', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => setPresenterProviderOverrides(null));

  it('Higgsfield: a pause that aborts the exact estimate does not lead to a paid submit', async () => {
    const m = await setupMondayMap();
    const pause = new AbortController();
    let estimates = 0;
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', async (_req, res) => {
      estimates++;
      // The first estimate is the quote at reservation time; the second is the job's exact estimate.
      if (estimates >= 2) {
        pause.abort(new Error('Cancellation was requested.'));
        await sleep(150);
      }
      if (!res.destroyed) sendJson(res, 200, { usd: '0.0228' });
    });
    const posts: FakeRequest[] = [];
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (req, res) => {
      posts.push(req);
      sendJson(res, 200, { status: 'queued', request_id: '9417a243-e457-4075-895b-b68f3cda5301' });
    });

    const g = await higgsfieldCandidates(m);
    expect(estimates).toBe(1);
    await runPresenterGenerationJob(m.ctx, { generationId: g.id }, { signal: pause.signal, isCancelRequested: () => pause.signal.aborted, attempt: 1 });

    expect(estimates).toBe(2);
    // The job learned of the pause before anything paid was sent: nothing may be POSTed.
    expect(posts).toHaveLength(0);
    expect((await getPresenterGeneration(m.ctx, g.id))!.status).toBe('reserved');
  }, 120_000);

  it('the same through the real queue: the owner pauses while the job waits for the estimate, and the job still pays', async () => {
    const m = await setupMondayMap();
    let estimates = 0;
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', async (_req, res) => {
      estimates++;
      if (estimates >= 2) {
        // The owner presses Pause while the worker waits for Higgsfield's estimate.
        await pauseWorkspace(m.ctx, 'Stop spending now.');
        // Long enough for the job's heartbeat to see the cancellation and abort its signal.
        await sleep(400);
      }
      if (!res.destroyed) sendJson(res, 200, { usd: '0.0228' });
    });
    const posts: FakeRequest[] = [];
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (req, res) => {
      posts.push(req);
      sendJson(res, 200, { status: 'queued', request_id: '9417a243-e457-4075-895b-b68f3cda5302' });
    });
    const g = await higgsfieldCandidates(m);

    await runPendingJobs({ now: m.clock.now, workspaceId: m.ctx.workspaceId, max: 1, heartbeatMs: 25 });

    expect(estimates).toBe(2);
    expect(posts).toHaveLength(0);
    expect((await getPresenterGeneration(m.ctx, g.id))!.submitStartedAt).toBeNull();
  }, 120_000);
});
