/**
 * Review (idempotency, money): Higgsfield's 422 "Idempotency-Key was already used with
 * different request parameters" proves that a request with this key was ACCEPTED earlier
 * ("A request rejected before acceptance … does not consume the key"; docs, idempotency page).
 * It can only come back on a resend after a lost answer. `classifyHiggsfieldSubmit` maps it to
 * a final `rejected` ("Higgsfield refused the request as invalid"), and the job then closes the
 * generation as "not made before anything was paid" and RELEASES its reservation, while the
 * original request runs and is charged. Design §6.4: a 422 mismatch "is a bug, never a reason to
 * mint a new key"; the next render then mints one (a new attempt) and pays again. It should be
 * held as unknown for the owner, with the money still reserved.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations } from '@/db/schema';
import {
  createPresenterVersion,
  getPresenterGeneration,
  requestLookCandidates,
  setPresenterGenerationTestHooks,
  setPresenterProviderOverrides,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { useTestDb } from '../helpers/db';
import { sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap } from '../creative/helpers';
import { APPEARANCE, STYLE_LINE, passLikenessModel } from '../creative/presenter-helpers';

const HOSTS = ['api.higgsfield.ai', 'cdn.higgsfield.ai'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
let server: FakeServer;

beforeAll(async () => {
  server = await startFakeServer();
});
afterAll(async () => {
  await server.close();
});

describe('review: a Higgsfield idempotency mismatch after a lost answer', () => {
  useTestDb({ postgres: true });
  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => {
    setPresenterGenerationTestHooks(null);
    setPresenterProviderOverrides(null);
  });

  it('keeps the money reserved and asks the owner, instead of closing the generation as never paid', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    const posts: FakeRequest[] = [];
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (req, res) => {
      posts.push(req);
      // The first send is accepted (its answer is then lost); the resend is answered 422.
      if (posts.length === 1) return sendJson(res, 200, { status: 'queued', request_id: '9417a243-e457-4075-895b-b68f3cda5301' });
      sendJson(res, 422, { detail: 'Idempotency-Key was already used with different request parameters' });
    });

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Look with Higgsfield' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    setPresenterGenerationTestHooks({
      afterSubmit: () => {
        throw new Error('The worker stopped before it recorded the answer.');
      },
    });
    await drainAll(m.ctx, m.clock);
    setPresenterGenerationTestHooks(null);
    m.clock.advance(31_000);
    await drainAll(m.ctx, m.clock);
    expect(posts).toHaveLength(2);

    const after = (await getPresenterGeneration(m.ctx, g.id))!;
    const [reservation] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, g.costReservationId!)).limit(1));
    expect(after.status).toBe('unknown');
    expect(reservation!.status).toBe('active');
  }, 120_000);
});
