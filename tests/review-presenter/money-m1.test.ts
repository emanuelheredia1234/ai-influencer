/**
 * Review (money): a pause that arrives while a finished, paid result is being downloaded must
 * not throw the result away.
 *
 * Pausing a workspace asks running marketing jobs to stop; the queue's heartbeat then aborts
 * the job's AbortSignal (`run.signal`). `collect` downloads outputs with that signal, and
 * `downloadOutput` maps "the caller's signal was aborted" to a NON-retryable `download_failed`
 * ("The download was cancelled."). `collect` treats every non-retryable download failure as
 * "the provider made it, the file cannot be used" (`closeUnusable`): the generation ends
 * `failed`, its cost is settled (here the billed $0.16), the result is never stored, and the
 * attempt counts against the per-shot limit. The design (§6.6) says a request that was sent
 * finishes and is collected after the pause.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { costReservations } from '@/db/schema';
import { createPresenterVersion, getPresenterGeneration, requestLookCandidates, setPresenterProviderOverrides, startRealisticLook } from '@/server/creative';
import { runPresenterGenerationJob } from '@/server/creative/presenter-generations';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { png, sendBytes, sendJson, sleep, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel } from '../creative/presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai'];
let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(11);
});
afterAll(async () => {
  await server.close();
});

describe('review: a pause during the download of a paid result', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => setPresenterProviderOverrides(null));

  it('keeps the generation to be collected later instead of settling it as failed and unusable', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
    const posts: FakeRequest[] = [];
    server.on('POST', '/v1/images/generations', (req, res) => {
      posts.push(req);
      sendJson(res, 200, { request_id: 'img-1' });
    });
    server.on('GET', '/v1/images/img-1', (_req, res) =>
      sendJson(res, 200, {
        request_id: 'img-1',
        status: 'done',
        data: [1, 2, 3, 4].map((n) => ({ url: `https://imgen.x.ai/out/${n}.png`, mime_type: 'image/png' })),
        usage: { cost_in_usd_ticks: 1_600_000_000 },
      }),
    );
    // The pause lands while the first output is on its way (before its response headers).
    const pause = new AbortController();
    server.on('GET', /^\/out\/\d\.png$/, async (_req, res) => {
      pause.abort(new Error('Cancellation was requested.'));
      await sleep(150);
      if (!res.destroyed) sendBytes(res, portrait, 'image/png');
    });

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with xAI' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    // First run: written ahead and sent; the first status check is a few seconds later.
    await drainAll(m.ctx, m.clock);
    expect(posts).toHaveLength(1);
    expect((await getPresenterGeneration(m.ctx, g.id))!.status).toBe('submitted');

    // The next run (as the queue runs it: the job's signal is aborted when a pause is noticed).
    await runPresenterGenerationJob(m.ctx, { generationId: g.id }, { signal: pause.signal, isCancelRequested: () => pause.signal.aborted, attempt: 2 });

    const after = (await getPresenterGeneration(m.ctx, g.id))!;
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, g.costReservationId!)).limit(1));
    // Interrupted, not unusable: still waiting to be collected, its money still reserved.
    expect(after.status).toBe('submitted');
    expect(after.actualMinor).toBeNull();
    expect(reservation!.status).toBe('active');
  }, 120_000);
});
