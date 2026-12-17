/**
 * Realistic presenter generations as jobs (presenter-video design §6.4–§6.6, §14): pausing
 * mid-flight, a worker crash between the write-ahead and the send (xAI: unknown, never resent;
 * Higgsfield: the identical request again with the same Idempotency-Key), the owner resolving an
 * unknown outcome, billed and quoted settlements, and Higgsfield webhooks (signature, timestamp
 * window, dedupe by webhook id, a wake that only moves the next status check forward).
 * xAI and Higgsfield run against a local fake HTTP server; nothing reaches the network.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs, presenterGenerations } from '@/db/schema';
import { getBudgetSummary, listAttention, pauseWorkspace, resumeWorkspace, type Ctx } from '@/server/core';
import {
  approveScript,
  createPresenterVersion,
  draftScript,
  getPresenterGeneration,
  getRealisticLook,
  getRender,
  handlePresenterVideoWebhook,
  listPresenterGenerations,
  requestLookCandidates,
  requestRender,
  resolveUnknownGeneration,
  setPresenterGenerationTestHooks,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  startRealisticLook,
} from '@/server/creative';
import { saveCredential } from '@/server/providers/credentials';
import { scriptPresenterSimulator, signHiggsfieldWebhook } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { createTestWorkspace } from '../helpers/factories';
import { png, sendBytes, sendJson, startFakeServer, type FakeRequest, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap, useSimulatorRenderer, type MondayMap } from './helpers';
import { APPEARANCE, STYLE_LINE, approvedSimulatedLook, passLikenessModel, queuedJobs, settleJobs } from './presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai', 'api.higgsfield.ai', 'cdn.higgsfield.ai'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';
const WHSEC = `whsec_${Buffer.from('presenter-webhook-secret-0123456789').toString('base64')}`;

let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(7);
});
afterAll(async () => {
  await server.close();
});

async function generationRow(ctx: Ctx, id: string) {
  return (await getPresenterGeneration(ctx, id))!;
}

async function jobOf(id: string) {
  const [row] = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, id)).limit(1));
  return row!;
}

async function reservationOf(id: string) {
  const [row] = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.id, id)).limit(1));
  return row!;
}

/** A new draft revision of Nora with a look started on `provider` (no voice). */
async function startLook(m: MondayMap, provider: 'xai' | 'higgsfield') {
  const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: `Look with ${provider}` });
  await startRealisticLook(m.ctx, draft.id, { provider, appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
  return draft;
}

describe('creative: presenter generation jobs', () => {
  useTestDb({ postgres: true });

  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), likenessModel: passLikenessModel });
  });
  afterEach(() => {
    setPresenterGenerationTestHooks(null);
    setPresenterProviderOverrides(null);
    setVideoRendererOverride(null);
  });

  it('xAI: a worker crash between the write-ahead and the send ends unknown and is never resent; the owner resolves it', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
    const posts: FakeRequest[] = [];
    server.on('POST', '/v1/images/generations', (req, res) => {
      posts.push(req);
      sendJson(res, 200, { request_id: `img-${posts.length}` });
    });
    server.on('GET', /^\/v1\/images\/img-\d+$/, (req, res) =>
      sendJson(res, 200, {
        request_id: req.path.split('/').pop(),
        status: 'done',
        data: [1, 2, 3, 4].map((n) => ({ url: `https://imgen.x.ai/out/${n}.png`, mime_type: 'image/png' })),
        usage: { cost_in_usd_ticks: 1_600_000_000 },
      }),
    );
    server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));

    const draft = await startLook(m, 'xai');
    const before = (await getBudgetSummary(m.ctx))!;
    const first = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    // xAI list price, 4 images at $0.04, reserved with the 25 % margin.
    expect(first).toMatchObject({ provider: 'xai', status: 'reserved', quotedMinor: 20 });

    // The worker dies right after the write-ahead committed: nothing was sent.
    setPresenterGenerationTestHooks({
      afterWriteAhead: () => {
        throw new Error('The worker stopped.');
      },
    });
    await drainAll(m.ctx, m.clock);
    expect(await generationRow(m.ctx, first.id)).toMatchObject({ status: 'submitting', requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(posts).toHaveLength(0);
    // The stored request never holds the images, only their ids and hashes.
    expect(JSON.stringify((await generationRow(m.ctx, first.id)).requestBody)).not.toContain('base64');

    setPresenterGenerationTestHooks(null);
    m.clock.advance(31_000);
    await drainAll(m.ctx, m.clock);
    const lost = await generationRow(m.ctx, first.id);
    expect(lost.status).toBe('unknown');
    // xAI has no idempotency key: never sent again.
    expect(posts).toHaveLength(0);
    expect((await jobOf(lost.jobId!)).status).toBe('held');
    expect((await reservationOf(lost.costReservationId!)).status).toBe('active');
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 20);
    expect((await listAttention(m.ctx)).find((a) => a.code === 'presenter_generation_unknown' && a.subjectId === first.id)).toMatchObject({ kind: 'held', status: 'open' });

    // The owner checks the console: it was not created. The money is released.
    await resolveUnknownGeneration(m.ctx, first.id, { kind: 'not_created' });
    expect(await generationRow(m.ctx, first.id)).toMatchObject({ status: 'cancelled', actualMinor: 0 });
    expect((await reservationOf(first.costReservationId!)).status).toBe('released');
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor);
    expect((await listAttention(m.ctx, { status: 'all' })).find((a) => a.code === 'presenter_generation_unknown' && a.subjectId === first.id)?.status).toBe('resolved');

    // A new attempt has a new key. This time the answer is lost after the send.
    const second = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    expect(second.attemptNo).toBe(2);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    setPresenterGenerationTestHooks({
      afterSubmit: () => {
        throw new Error('The worker stopped before it recorded the answer.');
      },
    });
    await drainAll(m.ctx, m.clock);
    setPresenterGenerationTestHooks(null);
    m.clock.advance(31_000);
    await drainAll(m.ctx, m.clock);
    expect(await generationRow(m.ctx, second.id)).toMatchObject({ status: 'unknown' });
    expect(posts).toHaveLength(1);

    // It was created, under img-1: polling resumes and the bill comes with the result.
    await resolveUnknownGeneration(m.ctx, second.id, { kind: 'created', providerRequestId: 'img-1' });
    await settleJobs(m);
    const done = await generationRow(m.ctx, second.id);
    expect(done).toMatchObject({ status: 'succeeded', providerRequestId: 'img-1', costBasis: 'billed', billedMicroUsd: 160_000, actualMinor: 16 });
    expect(done.outputAssetIds).toHaveLength(4);
    expect(posts).toHaveLength(1);
    expect((await reservationOf(done.costReservationId!)).status).toBe('settled');
    const look = await getRealisticLook(m.ctx, draft.id);
    expect(look.candidates).toHaveLength(4);
    // Owner only.
    await expect(resolveUnknownGeneration({ ...m.ctx, actor: { ...m.ctx.actor, role: 'editor' } }, second.id, { kind: 'keep_cost' })).rejects.toMatchObject({ code: 'forbidden' });
  }, 120_000);

  it('Higgsfield: after a lost answer the identical request is sent again with the same Idempotency-Key, and one request exists', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    const estimates: FakeRequest[] = [];
    const posts: FakeRequest[] = [];
    const byKey = new Map<string, { hash: string; id: string }>();
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (req, res) => {
      estimates.push(req);
      sendJson(res, 200, { usd: '0.0228' });
    });
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (req, res) => {
      posts.push(req);
      const key = String(req.headers['idempotency-key'] ?? '');
      const hash = createHash('sha256').update(`${req.query.toString()}|${req.body.toString('utf8')}`).digest('hex');
      const known = byKey.get(key);
      if (known && known.hash !== hash) return sendJson(res, 422, { detail: 'Idempotency-Key was already used with different request parameters' });
      if (!known) byKey.set(key, { hash, id: `9417a243-e457-4075-895b-b68f3cda53${String(byKey.size + 1).padStart(2, '0')}` });
      const id = byKey.get(key)!.id;
      sendJson(res, 200, { status: 'queued', request_id: id, status_url: `https://api.higgsfield.ai/requests/${id}/status`, cancel_url: `https://api.higgsfield.ai/requests/${id}/cancel` });
    });
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) =>
      sendJson(res, 200, { status: 'completed', request_id: req.path.split('/')[2], images: [1, 2, 3, 4].map((n) => ({ url: `https://cdn.higgsfield.ai/out/${n}.png` })) }),
    );
    server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));
    const deletes: FakeRequest[] = [];
    server.on('DELETE', /^\/requests\/[0-9a-f-]+$/, (req, res) => {
      deletes.push(req);
      sendJson(res, 200, {});
    });

    const draft = await startLook(m, 'higgsfield');
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    // Higgsfield's free estimate for this exact request: $0.0228 → 3 cents, no margin.
    expect(g).toMatchObject({ provider: 'higgsfield', quotedMinor: 3 });
    expect(estimates).toHaveLength(1);

    setPresenterGenerationTestHooks({
      afterSubmit: () => {
        throw new Error('The worker stopped before it recorded the answer.');
      },
    });
    await drainAll(m.ctx, m.clock);
    expect(posts).toHaveLength(1);
    expect(await generationRow(m.ctx, g.id)).toMatchObject({ status: 'submitting' });

    setPresenterGenerationTestHooks(null);
    m.clock.advance(31_000);
    await settleJobs(m);
    // Sent again: the same key and the byte-identical body; Higgsfield answered with the original request.
    expect(posts).toHaveLength(2);
    expect(posts.map((p) => p.headers['idempotency-key'])).toEqual([g.idempotencyKey, g.idempotencyKey]);
    expect(posts[1]!.body.equals(posts[0]!.body)).toBe(true);
    expect(posts.every((p) => p.headers.authorization === `Key ${HF_KEY}`)).toBe(true);
    expect(byKey.size).toBe(1);
    const done = await generationRow(m.ctx, g.id);
    expect(done).toMatchObject({ status: 'succeeded', providerRequestId: '9417a243-e457-4075-895b-b68f3cda5301', costBasis: 'quoted', actualMinor: 3 });
    expect(done.outputAssetIds).toHaveLength(4);
    // The provider's copy is deleted once the outputs are stored.
    expect(deletes.map((d) => d.path)).toEqual(['/requests/9417a243-e457-4075-895b-b68f3cda5301']);
    // No webhook address without a public https APP_URL: polling only.
    expect(posts[0]!.query.get('hf_webhook')).toBeNull();
  }, 120_000);

  it('sends at most two live requests of a workspace at once; the third waits for a free slot', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
    const posts: FakeRequest[] = [];
    let done = false;
    server.on('POST', '/v1/images/generations', (req, res) => {
      posts.push(req);
      sendJson(res, 200, { request_id: `img-${posts.length}` });
    });
    server.on('GET', /^\/v1\/images\/img-\d+$/, (req, res) =>
      done
        ? sendJson(res, 200, { status: 'done', data: [{ url: `https://imgen.x.ai/out/1.png`, mime_type: 'image/png' }], usage: { cost_in_usd_ticks: 400_000_000 } })
        : sendJson(res, 202, { status: 'pending', request_id: req.path.split('/').pop() }),
    );
    server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));
    // Three different outputs (a second request for the same one returns the first: insert-or-find).
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await requestLookCandidates(m.ctx, (await startLook(m, 'xai')).id)).generations[0]!.id);
    await drainAll(m.ctx, m.clock);
    expect(posts).toHaveLength(2);
    expect((await Promise.all(ids.map((id) => generationRow(m.ctx, id)))).map((g) => g.status)).toEqual(['submitted', 'submitted', 'reserved']);
    done = true;
    await settleJobs(m, { stepMs: 5_000 });
    expect(posts).toHaveLength(3);
    expect((await Promise.all(ids.map((id) => generationRow(m.ctx, id)))).map((g) => [g.status, g.costBasis, g.actualMinor])).toEqual([
      ['succeeded', 'billed', 4],
      ['succeeded', 'billed', 4],
      ['succeeded', 'billed', 4],
    ]);
  }, 120_000);

  it('a moderated shot blocks the render; trying again pays only for that shot, up to the per-shot limit', async () => {
    const m = await setupMondayMap();
    setPresenterProviderOverrides({ stillClips: true });
    await useSimulatorRenderer();
    await approvedSimulatedLook(m, { voice: false });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    await scriptPresenterSimulator(m.ctx, 'moderated');
    const first = (await requestRender(m.ctx, rev.id)).render;
    await settleJobs(m);
    const blocked = (await getRender(m.ctx, first.id))!;
    expect(blocked).toMatchObject({ status: 'blocked', actualCostMinor: 24 });
    expect(blocked.settings.holdCode).toBe('presenter_moderated');
    expect(blocked.error).toContain('never rewritten');
    const [hook, cta] = await listPresenterGenerations(m.ctx, { renderId: first.id }).then((rows) => rows.sort((a, b) => (a.sceneId! < b.sceneId! ? -1 : 1)));
    expect([hook!.status, hook!.actualMinor, cta!.status, cta!.actualMinor]).toEqual(['moderated', 0, 'succeeded', 24]);
    expect((await reservationOf(first.costReservationId!)).status).toBe('released');
    expect((await listAttention(m.ctx)).find((a) => a.code === 'presenter_shot_failed' && a.subjectId === first.id)).toMatchObject({ kind: 'held' });

    // Try again: a new attempt for the hook; the call to action is reused at no cost.
    await scriptPresenterSimulator(m.ctx, 'moderated');
    const second = (await requestRender(m.ctx, rev.id)).render;
    const entries = second.settings.presenterClips as { sceneId: string; generationId: string; costBasis: string }[];
    expect(entries.map((e) => [e.sceneId, e.costBasis])).toEqual([
      [hook!.sceneId, 'pending'],
      [cta!.sceneId, 'reused'],
    ]);
    expect(entries[1]!.generationId).toBe(cta!.id);
    await settleJobs(m);
    expect((await getRender(m.ctx, second.id))!.status).toBe('blocked');
    // Two paid attempts at this shot without a usable clip: the owner changes the shot first.
    await expect(requestRender(m.ctx, rev.id)).rejects.toMatchObject({ code: 'presenter_attempts_exhausted' });
  }, 120_000);

  it('Higgsfield webhooks: verified, deduplicated by webhook id, and they only move the next status check forward', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    await saveCredential(m.ctx, 'higgsfield_webhook', WHSEC);
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { status: 'queued', request_id: '5517a243-e457-4075-895b-b68f3cda5300' }));
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (_req, res) => sendJson(res, 200, { status: 'in_progress', request_id: '5517a243-e457-4075-895b-b68f3cda5300' }));

    const draft = await startLook(m, 'higgsfield');
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    await drainAll(m.ctx, m.clock);
    const submitted = await generationRow(m.ctx, g.id);
    expect(submitted.status).toBe('submitted');
    const waiting = await jobOf(submitted.jobId!);
    expect(waiting.status).toBe('queued');
    expect(waiting.runAt.getTime()).toBeGreaterThan(m.clock.now().getTime());

    const body = JSON.stringify({ request_id: '5517a243-e457-4075-895b-b68f3cda5300', status: 'completed', images: [{ url: 'https://evil.example/x.png' }] });
    const signed = (id: string, at = m.clock.now(), secret = WHSEC) => {
      const ts = Math.floor(at.getTime() / 1000);
      return new Headers({ 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': signHiggsfieldWebhook(body, secret, id, ts) });
    };
    const deliver = (headers: Headers, workspaceHint: string | null = m.ctx.workspaceId) => handlePresenterVideoWebhook(body, headers, { workspaceHint, now: m.clock.now() });

    // A wrong signature, a stale timestamp, an unknown workspace: refused, nothing moves.
    expect(await deliver(signed('msg_1', m.clock.now(), `whsec_${Buffer.from('another-secret-0123456789abcdef').toString('base64')}`))).toMatchObject({ status: 401 });
    expect(await deliver(signed('msg_1', new Date(m.clock.now().getTime() - 6 * 60_000)))).toMatchObject({ status: 401 });
    expect(await deliver(signed('msg_1'), 'ws_aaaaaaaaaaaaaaaa')).toMatchObject({ status: 400 });
    expect(await deliver(signed('msg_1'), null)).toMatchObject({ status: 400 });
    expect((await jobOf(waiting.id)).runAt.getTime()).toBe(waiting.runAt.getTime());

    // Another workspace's address does not reach this generation (tenancy).
    const other = await createTestWorkspace({ name: 'Other studio', now: m.clock.now });
    expect(await deliver(signed('msg_1'), other.ctx.workspaceId)).toMatchObject({ status: 204 });
    expect((await jobOf(waiting.id)).runAt.getTime()).toBe(waiting.runAt.getTime());

    // A valid delivery wakes the job; the body's URL is never used.
    expect(await deliver(signed('msg_1'))).toMatchObject({ status: 204 });
    expect((await jobOf(waiting.id)).runAt.getTime()).toBe(m.clock.now().getTime());
    expect((await generationRow(m.ctx, g.id)).providerMeta.webhookEvents).toEqual(['msg_1']);
    // A duplicate is absorbed.
    expect(await deliver(signed('msg_1'))).toMatchObject({ status: 204 });
    expect((await generationRow(m.ctx, g.id)).providerMeta.webhookEvents).toEqual(['msg_1']);
    // The job polls the authenticated status endpoint (still in progress), not the body.
    await drainAll(m.ctx, m.clock);
    expect(await generationRow(m.ctx, g.id)).toMatchObject({ status: 'submitted', outputAssetIds: [] });
    expect(server.requests.some((r) => r.host === 'evil.example')).toBe(false);
  }, 120_000);

  it('the webhook route reads a bounded body and answers fast', async () => {
    const { POST } = await import('@/app/api/webhooks/presenter-video/route');
    const big = new Request('http://studio.test/api/webhooks/presenter-video?workspace=ws_aaaaaaaaaaaaaaaa', { method: 'POST', body: 'x'.repeat(70 * 1024) });
    expect((await POST(big)).status).toBe(413);
    const none = new Request('http://studio.test/api/webhooks/presenter-video', { method: 'POST', body: '{}' });
    expect((await POST(none)).status).toBe(400);
  });

  describe('pausing mid-flight', () => {
    beforeEach(() => setPresenterProviderOverrides({ stillClips: true }));

    it('clips not yet sent are cancelled and released; the render is held and nothing is spent', async () => {
      const m = await setupMondayMap();
      await useSimulatorRenderer();
      await approvedSimulatedLook(m, { voice: false });
      const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
      const before = (await getBudgetSummary(m.ctx))!;
      const { render } = await requestRender(m.ctx, rev.id);
      expect(render.status).toBe('preparing');
      expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 60);

      await pauseWorkspace(m.ctx, 'Checking the look.');
      const generations = await listPresenterGenerations(m.ctx, { renderId: render.id });
      expect(generations.map((g) => g.status)).toEqual(['cancelled', 'cancelled']);
      expect(generations.every((g) => g.submitStartedAt === null)).toBe(true);
      const held = (await getRender(m.ctx, render.id))!;
      expect(held).toMatchObject({ status: 'blocked' });
      expect(held.settings.holdCode).toBe('cancelled');
      const budget = (await getBudgetSummary(m.ctx))!;
      expect([budget.reservedMinor, budget.spentMinor]).toEqual([before.reservedMinor, before.spentMinor]);
      expect((await listAttention(m.ctx)).find((a) => a.code === 'presenter_shot_failed' && a.subjectId === render.id)).toMatchObject({ kind: 'held' });

      // After the pause the owner asks again: new attempts, and the video is made.
      await resumeWorkspace(m.ctx);
      const again = await requestRender(m.ctx, rev.id);
      expect(again.render.status).toBe('preparing');
      await settleJobs(m);
      expect((await getRender(m.ctx, again.render.id))!.status).toBe('succeeded');
      expect((await listPresenterGenerations(m.ctx, { renderId: again.render.id })).map((g) => g.attemptNo)).toEqual([2, 2]);
    }, 120_000);

    it('clips already running are collected after the pause (they are paid) and the video is composed once work resumes', async () => {
      const m = await setupMondayMap();
      await useSimulatorRenderer();
      await approvedSimulatedLook(m, { voice: false });
      const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
      const { render } = await requestRender(m.ctx, rev.id);
      await drainAll(m.ctx, m.clock);
      // Sent; two seconds in, the simulator is working on them (too late to cancel).
      m.clock.advance(2_000);
      expect((await listPresenterGenerations(m.ctx, { renderId: render.id })).map((g) => g.status)).toEqual(['submitted', 'submitted']);

      await pauseWorkspace(m.ctx, 'Lunch break.');
      const paused = await listPresenterGenerations(m.ctx, { renderId: render.id });
      expect(paused.map((g) => g.status)).toEqual(['submitted', 'submitted']);
      // Each has a new job that waits for the pause to end.
      for (const g of paused) expect((await jobOf(g.jobId!)).status).toBe('queued');
      m.clock.advance(10_000);
      expect(await drainAll(m.ctx, m.clock)).toBe(0);
      expect((await getRender(m.ctx, render.id))!.status).toBe('preparing');

      await resumeWorkspace(m.ctx);
      await settleJobs(m);
      const done = (await getRender(m.ctx, render.id))!;
      expect(done).toMatchObject({ status: 'succeeded', actualCostMinor: 48 });
      expect((await listPresenterGenerations(m.ctx, { renderId: render.id })).map((g) => [g.status, g.attemptNo])).toEqual([
        ['succeeded', 1],
        ['succeeded', 1],
      ]);
      expect((await queuedJobs(m.ctx)).length).toBe(0);
    }, 120_000);

    it('a request still queued at the provider is cancelled there: refunded, nothing spent', async () => {
      const m = await setupMondayMap();
      await useSimulatorRenderer();
      await approvedSimulatedLook(m, { voice: false });
      const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
      const before = (await getBudgetSummary(m.ctx))!;
      const { render } = await requestRender(m.ctx, rev.id);
      await drainAll(m.ctx, m.clock);
      await pauseWorkspace(m.ctx, 'Wrong line.');
      const generations = await listPresenterGenerations(m.ctx, { renderId: render.id });
      expect(generations.map((g) => [g.status, g.actualMinor])).toEqual([
        ['cancelled', 0],
        ['cancelled', 0],
      ]);
      const budget = (await getBudgetSummary(m.ctx))!;
      expect([budget.reservedMinor, budget.spentMinor]).toEqual([before.reservedMinor, before.spentMinor]);
      expect((await getRender(m.ctx, render.id))!.status).toBe('blocked');
      const rows = await withSystem((tx) => tx.select().from(presenterGenerations).where(and(eq(presenterGenerations.workspaceId, m.ctx.workspaceId), eq(presenterGenerations.renderId, render.id))));
      expect(rows.every((r) => r.providerRequestId?.startsWith('sim_'))).toBe(true);
    }, 120_000);
  });
});
