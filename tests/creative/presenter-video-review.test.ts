/**
 * Realistic presenter, review fixes and the last §12 pieces: a new face or voice needs fresh
 * grants; drafting without a voice keeps the storyboard contiguous; a lost xAI speech answer is
 * never resent and its quoted maximum is kept; cancelling a preparing render; Higgsfield
 * webhooks without a signing secret (unsigned hints); the weekly Higgsfield usage check; the
 * budget view's presenter costs by basis; and the AI presenter row on Settings → Connections.
 * xAI and Higgsfield run against a local fake HTTP server; nothing reaches the network.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { jobs, rightsGrants } from '@/db/schema';
import { getBudgetSummary, listAttention, runPendingJobs, updateSettings } from '@/server/core';
import {
  approveRealisticLook,
  approveScript,
  cancelRender,
  createPresenterVersion,
  draftScript,
  editScript,
  finalizeRealisticLook,
  getRealisticLook,
  getRender,
  handlePresenterVideoWebhook,
  listPresenterGenerations,
  lookOf,
  nextUsageCheckAt,
  pickLookFront,
  requestLookCandidates,
  requestLookViews,
  requestLookVoiceSample,
  requestRender,
  runPresenterUsageCheck,
  schedulePresenterUsageCheck,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  startRealisticLook,
} from '@/server/creative';
import { budgetView } from '@/server/measurement';
import { connectionsOverview } from '@/server/operations';
import { saveCredential } from '@/server/providers/credentials';
import { simulatedSpeechWav } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { createTestWorkspace } from '../helpers/factories';
import { png, sendBytes, sendJson, startFakeServer, type FakeServer } from '../providers/presenter-video/fake-server';
import { drainAll, setupMondayMap, useSimulatorRenderer, type MondayMap } from './helpers';
import { APPEARANCE, STYLE_LINE, approvedSimulatedLook, passLikenessModel, settleJobs } from './presenter-helpers';

const HOSTS = ['api.x.ai', 'imgen.x.ai', 'vidgen.x.ai', 'api.higgsfield.ai', 'cdn.higgsfield.ai'];
const HF_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_secret_value_123';

let server: FakeServer;
let portrait: Uint8Array;

beforeAll(async () => {
  server = await startFakeServer();
  portrait = await png(11);
});
afterAll(async () => {
  await server.close();
});

async function grantsOf(m: MondayMap, versionId: string) {
  return withSystem((tx) => tx.select().from(rightsGrants).where(and(eq(rightsGrants.workspaceId, m.ctx.workspaceId), eq(rightsGrants.subjectId, versionId))));
}

/** Contiguous from 0: every scene starts where the one before it ended. */
function contiguous(scenes: readonly { startMs: number; endMs: number }[]): boolean {
  return scenes.every((s, i) => s.startMs === (i === 0 ? 0 : scenes[i - 1]!.endMs) && s.endMs > s.startMs);
}

/** Higgsfield's candidate step against the fake server: $0.0228 estimated, completed at once. */
function higgsfieldCandidates() {
  let made = 0;
  server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
  server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => {
    made++;
    const id = `7717a243-e457-4075-895b-b68f3cda53${String(made).padStart(2, '0')}`;
    sendJson(res, 200, { status: 'queued', request_id: id, status_url: `https://api.higgsfield.ai/requests/${id}/status` });
  });
  server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (req, res) =>
    sendJson(res, 200, { status: 'completed', request_id: req.path.split('/')[2], images: [1, 2, 3, 4].map((n) => ({ url: `https://cdn.higgsfield.ai/out/${n}.png` })) }),
  );
  server.on('GET', /^\/out\/\d\.png$/, (_req, res) => sendBytes(res, portrait, 'image/png'));
  server.on('DELETE', /^\/requests\/[0-9a-f-]+$/, (_req, res) => sendJson(res, 200, {}));
}

describe('creative: realistic presenter review fixes', () => {
  useTestDb({ postgres: true });

  beforeEach(() => {
    server.reset();
    setPresenterProviderOverrides({ fetch: server.mappedFetch(HOSTS), stillClips: true, likenessModel: passLikenessModel });
  });
  afterEach(() => {
    setPresenterProviderOverrides(null);
    setVideoRendererOverride(null);
  });

  it('a new face or voice on a revision drafted from an approved look needs a fresh attestation and voice grant', async () => {
    const m = await setupMondayMap();
    const first = await approvedSimulatedLook(m);
    const firstGrants = await grantsOf(m, first.id);
    expect(firstGrants).toHaveLength(2);

    // A new revision carries the approved look, and with the same face and voice its grants.
    const carried = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Next revision' });
    expect(lookOf(carried)).toEqual(lookOf(first));
    expect([carried.likenessGrantId, carried.voiceGrantId]).toEqual([first.likenessGrantId, first.voiceGrantId]);

    // The owner makes another face with another voice on it: the carried grants no longer apply.
    await startRealisticLook(m.ctx, carried.id, { provider: 'simulator', appearance: 'Adult man in his forties, short grey beard, navy shirt', styleLine: STYLE_LINE, voice: { voiceId: 'sim-bright' } });
    let look = await getRealisticLook(m.ctx, carried.id);
    expect([look.version.likenessGrantId, look.version.voiceGrantId]).toEqual([null, null]);
    await requestLookCandidates(m.ctx, carried.id);
    await settleJobs(m);
    look = await getRealisticLook(m.ctx, carried.id);
    await pickLookFront(m.ctx, carried.id, look.candidates[2]!.assetId);
    await requestLookViews(m.ctx, carried.id);
    await settleJobs(m);
    const finished = await finalizeRealisticLook(m.ctx, carried.id);
    expect(finished.rights.likenessGrantId).toBeNull();
    expect(finished.rights.problems.join(' ')).toContain('likeness attestation');

    const approved = await approveRealisticLook(m.ctx, carried.id, { attestLikeness: true, attestVoice: true });
    const fresh = await grantsOf(m, carried.id);
    expect(fresh.map((g) => g.subjectType).sort()).toEqual(['likeness', 'voice']);
    expect(approved.likenessGrantId).toBe(fresh.find((g) => g.subjectType === 'likeness')!.id);
    expect(approved.voiceGrantId).toBe(fresh.find((g) => g.subjectType === 'voice')!.id);
    expect(approved.likenessGrantId).not.toBe(first.likenessGrantId);
    expect(fresh.find((g) => g.subjectType === 'voice')!.source).toContain('sim-bright');
  }, 120_000);

  it('drafting without a voice keeps the storyboard contiguous when a presenter shot is clamped', async () => {
    const m = await setupMondayMap();
    await approvedSimulatedLook(m, { voice: false });
    const draft = await draftScript(m.ctx, m.worked.id);
    expect(contiguous(draft.storyboard)).toBe(true);
    const stretched = draft.storyboard.map((s, i) => (i === 0 ? { ...s, endMs: s.startMs + 12_000 } : s));
    const edited = await editScript(m.ctx, draft.id, { scenes: stretched });
    expect(edited.storyboard[0]!.endMs - edited.storyboard[0]!.startMs).toBe(8_000);
    expect(contiguous(edited.storyboard)).toBe(true);
    // Every other scene keeps its length.
    expect(edited.storyboard.slice(1).map((s) => s.endMs - s.startMs)).toEqual(draft.storyboard.slice(1).map((s) => s.endMs - s.startMs));
  }, 120_000);

  it('xAI speech: a lost answer is never resent; its quoted maximum is kept as its cost and the line is spoken as a new attempt', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
    let lose = true;
    server.on('POST', '/v1/tts', (_req, res) => {
      if (lose) return sendJson(res, 502, { error: 'upstream' });
      sendBytes(res, simulatedSpeechWav('This is a sample of the voice.').wav, 'audio/wav');
    });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: { voiceId: 'eve' } });
    const before = (await getBudgetSummary(m.ctx))!;

    const lost = await requestLookVoiceSample(m.ctx, draft.id);
    expect(lost.error).toContain('not sent again automatically');
    const [first] = await listPresenterGenerations(m.ctx, { purpose: 'voice_sample' });
    // Closed and settled at its quoted maximum, not left `unknown` for the owner (a cent at most).
    expect(first).toMatchObject({ provider: 'xai_tts', status: 'failed', costBasis: 'unbilled_estimate', attemptNo: 1 });
    expect(first!.actualMinor).toBe(first!.quotedMinor);
    expect(server.requests.filter((r) => r.path === '/v1/tts')).toHaveLength(1);
    const middle = (await getBudgetSummary(m.ctx))!;
    expect([middle.reservedMinor, middle.spentMinor - before.spentMinor]).toEqual([before.reservedMinor, first!.quotedMinor]);

    lose = false;
    const spoken = await requestLookVoiceSample(m.ctx, draft.id);
    expect(spoken.error).toBeNull();
    const attempts = await listPresenterGenerations(m.ctx, { purpose: 'voice_sample' });
    expect(attempts.map((g) => [g.attemptNo, g.status])).toEqual([
      [2, 'succeeded'],
      [1, 'failed'],
    ]);
    expect(attempts[0]!.idempotencyKey).not.toBe(attempts[1]!.idempotencyKey);
    expect(server.requests.filter((r) => r.path === '/v1/tts')).toHaveLength(2);
    expect(spoken.look.draft?.voiceSample).toMatchObject({ generationId: attempts[0]!.id });
    // The same line again is reused at no cost.
    await requestLookVoiceSample(m.ctx, draft.id);
    expect(server.requests.filter((r) => r.path === '/v1/tts')).toHaveLength(2);
  }, 120_000);

  it('the weekly Higgsfield usage check flags a gap over 5 % and clears it when the sums agree', async () => {
    const m = await setupMondayMap();
    // Without a Higgsfield key there is nothing to check or schedule.
    expect(await schedulePresenterUsageCheck(m.ctx)).toBeNull();
    expect(await runPresenterUsageCheck(m.ctx)).toMatchObject({ skipped: true, checked: [] });

    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    higgsfieldCandidates();
    let reported = '0.0228';
    server.on('GET', '/models/usage', (req, res) => {
      const thisMonth = req.query.get('start') === '2026-12-01T00:00:00.000Z';
      sendJson(res, 200, {
        time_series: [{ bucket: '2026-12-10', results: thisMonth ? [{ model: 'higgsfield-ai/soul/v2/standard', cost: reported, currency: 'USD' }] : [] }],
        total: 1,
        page: 1,
        limit: 100,
      });
    });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    await requestLookCandidates(m.ctx, draft.id);
    await settleJobs(m);
    expect((await listPresenterGenerations(m.ctx))[0]).toMatchObject({ status: 'succeeded', costBasis: 'quoted' });

    // Same sum: nothing to review. The next check is queued for the coming Monday.
    const agree = await runPresenterUsageCheck(m.ctx);
    expect(agree.checked).toEqual([expect.objectContaining({ period: '2026-12', recordedMicroUsd: 22_800, reportedMicroUsd: 22_800, generations: 1, verdict: 'match' })]);
    expect(agree.nextRunAt).toEqual(nextUsageCheckAt(m.clock.now()));
    expect(agree.nextRunAt!.toISOString()).toBe('2026-12-14T05:20:00.000Z');
    // Usage reads carry the key and the month so far, nothing else.
    const read = server.requests.find((r) => r.path === '/models/usage')!;
    expect(read.headers.authorization).toBe(`Key ${HF_KEY}`);
    expect(read.query.get('end')).toBe(m.clock.now().toISOString());

    // Higgsfield shows $1.50 (another app on the same key, say): flagged, no cost changed.
    reported = '1.50';
    const spentBefore = (await getBudgetSummary(m.ctx))!.spentMinor;
    expect((await runPresenterUsageCheck(m.ctx)).checked[0]).toMatchObject({ reportedMicroUsd: 1_500_000, verdict: 'mismatch' });
    const flagged = (await listAttention(m.ctx)).find((a) => a.code === 'presenter_usage_mismatch');
    expect(flagged).toMatchObject({ kind: 'review', status: 'open', actionHref: '/app/budget' });
    expect(flagged!.body).toContain('$1.5');
    expect((await getBudgetSummary(m.ctx))!.spentMinor).toBe(spentBefore);

    // Within 5 % (and under 5 cents apart): cleared.
    reported = '0.0230';
    expect((await runPresenterUsageCheck(m.ctx)).checked[0]!.verdict).toBe('match');
    expect((await listAttention(m.ctx, { status: 'all' })).find((a) => a.code === 'presenter_usage_mismatch')?.status).toBe('resolved');
  }, 120_000);

  it('the usage check runs as an essential weekly job, queued by the daily upkeep only where a Higgsfield key exists', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    server.on('GET', '/models/usage', (_req, res) => sendJson(res, 200, { time_series: [], total: 0, page: 1, limit: 100 }));
    const job = (await schedulePresenterUsageCheck(m.ctx))!;
    expect(job).toMatchObject({ type: 'presenter_gen.reconcile', category: 'essential', workflow: 'creative', status: 'queued' });
    expect(job.runAt.toISOString()).toBe('2026-12-14T05:20:00.000Z');
    // Idempotent per run date.
    expect((await schedulePresenterUsageCheck(m.ctx))!.id).toBe(job.id);

    m.clock.advance(4 * 24 * 3_600_000);
    await runPendingJobs({ now: m.clock.now, workspaceId: m.ctx.workspaceId, types: ['presenter_gen.reconcile'] });
    const [ran] = await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, job.id)));
    expect(ran!.status).toBe('succeeded');
    // It queued the next week's check.
    const next = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, m.ctx.workspaceId), eq(jobs.type, 'presenter_gen.reconcile'), eq(jobs.status, 'queued'))));
    expect(next.map((j) => j.runAt.toISOString())).toEqual(['2026-12-21T05:20:00.000Z']);

    // The sample workspace never has one.
    const demo = await createTestWorkspace({ isDemo: true, now: m.clock.now });
    expect(await schedulePresenterUsageCheck(demo.ctx)).toBeNull();
  }, 120_000);

  it('cancelling a preparing render frees its money; clips already sent are kept and reused by the next attempt', async () => {
    const m = await setupMondayMap();
    await useSimulatorRenderer();
    await approvedSimulatedLook(m, { voice: false });
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    const before = (await getBudgetSummary(m.ctx))!;

    // Not sent yet: the clips are cancelled with the render, and nothing stays reserved.
    const first = (await requestRender(m.ctx, rev.id)).render;
    expect(first.status).toBe('preparing');
    const cancelled = await cancelRender(m.ctx, first.id);
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect((await listPresenterGenerations(m.ctx, { renderId: first.id })).map((g) => [g.status, g.submitStartedAt])).toEqual([
      ['cancelled', null],
      ['cancelled', null],
    ]);
    let budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.spentMinor]).toEqual([before.reservedMinor, before.spentMinor]);

    // Already sent: they finish (they are paid) and wait for the next attempt.
    const second = (await requestRender(m.ctx, rev.id)).render;
    await drainAll(m.ctx, m.clock);
    expect((await listPresenterGenerations(m.ctx, { renderId: second.id })).map((g) => g.status)).toEqual(['submitted', 'submitted']);
    expect((await cancelRender(m.ctx, second.id)).status).toBe('cancelled');
    await settleJobs(m);
    const kept = await listPresenterGenerations(m.ctx, { renderId: second.id });
    expect(kept.map((g) => g.status)).toEqual(['succeeded', 'succeeded']);
    expect((await getRender(m.ctx, second.id))!).toMatchObject({ status: 'cancelled', actualCostMinor: 48 });

    const third = (await requestRender(m.ctx, rev.id)).render;
    expect(third.status).toBe('queued');
    expect((third.settings.presenterClips as { costBasis: string; generationId: string }[]).map((e) => e.costBasis)).toEqual(['reused', 'reused']);
    await settleJobs(m);
    expect((await getRender(m.ctx, third.id))!).toMatchObject({ status: 'succeeded', actualCostMinor: 0 });
    budget = (await getBudgetSummary(m.ctx))!;
    expect([budget.reservedMinor, budget.spentMinor - before.spentMinor]).toEqual([before.reservedMinor, 48]);
  }, 120_000);

  it('Higgsfield webhooks without a signing secret are unsigned hints: deduplicated, and they only move the next status check forward', async () => {
    const m = await setupMondayMap();
    await saveCredential(m.ctx, 'higgsfield', HF_KEY);
    const rid = '6617a243-e457-4075-895b-b68f3cda5300';
    server.on('POST', '/estimate/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { usd: '0.0228' }));
    server.on('POST', '/higgsfield-ai/soul/v2/standard', (_req, res) => sendJson(res, 200, { status: 'queued', request_id: rid }));
    server.on('GET', /^\/requests\/[0-9a-f-]+\/status$/, (_req, res) => sendJson(res, 200, { status: 'in_progress', request_id: rid }));
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const g = (await requestLookCandidates(m.ctx, draft.id)).generations[0]!;
    await drainAll(m.ctx, m.clock);
    const [submitted] = await listPresenterGenerations(m.ctx, { ids: [g.id] });
    expect(submitted!.status).toBe('submitted');
    const jobRow = async () => (await withSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, submitted!.jobId!))))[0]!;
    const waitingUntil = (await jobRow()).runAt.getTime();
    expect(waitingUntil).toBeGreaterThan(m.clock.now().getTime());

    const deliver = (body: string) => handlePresenterVideoWebhook(body, new Headers({ 'content-type': 'application/json' }), { workspaceHint: m.ctx.workspaceId, now: m.clock.now() });
    expect(await deliver('{not json')).toMatchObject({ status: 400 });
    expect(await deliver(JSON.stringify({ request_id: 'aaaa1111-0000-0000-0000-000000000000', status: 'completed' }))).toMatchObject({ status: 204 });
    expect((await jobRow()).runAt.getTime()).toBe(waitingUntil);

    expect(await deliver(JSON.stringify({ request_id: rid, status: 'completed', video: { url: 'https://evil.example/v.mp4' } }))).toMatchObject({ status: 204 });
    expect((await jobRow()).runAt.getTime()).toBe(m.clock.now().getTime());
    expect((await listPresenterGenerations(m.ctx, { ids: [g.id] }))[0]!.providerMeta.webhookEvents).toEqual([`${rid}:completed`]);
    expect(await deliver(JSON.stringify({ request_id: rid, status: 'completed' }))).toMatchObject({ status: 204 });
    expect((await listPresenterGenerations(m.ctx, { ids: [g.id] }))[0]!.providerMeta.webhookEvents).toEqual([`${rid}:completed`]);
    // The job reads the authenticated status (still in progress): the hint never carries a result.
    await drainAll(m.ctx, m.clock);
    expect((await listPresenterGenerations(m.ctx, { ids: [g.id] }))[0]).toMatchObject({ status: 'submitted', outputAssetIds: [] });
    expect(server.requests.some((r) => r.host === 'evil.example')).toBe(false);
  }, 120_000);

  it('the budget view shows the month’s presenter costs by basis', async () => {
    const m = await setupMondayMap();
    await approvedSimulatedLook(m);
    const view = await budgetView(m.ctx, '2026-12');
    const presenterSteps = view.reservations.filter((r) => r.costBasis !== null);
    expect(presenterSteps.length).toBeGreaterThan(0);
    expect(presenterSteps.every((r) => r.status === 'settled' && r.costBasis === 'modeled')).toBe(true);
    expect(view.presenterCosts).toEqual([
      expect.objectContaining({ basis: 'modeled', count: presenterSteps.length, amountMinor: presenterSteps.reduce((sum, r) => sum + (r.actualMinor ?? 0), 0) }),
    ]);
    // Other reservations carry no presenter basis.
    const generations = await listPresenterGenerations(m.ctx);
    expect(presenterSteps.map((r) => r.id).sort()).toEqual(generations.map((g) => g.costReservationId!).sort());
  }, 120_000);

  it('Settings → Connections has an AI presenter row, with the Higgsfield and xAI keys under it', async () => {
    const m = await setupMondayMap();
    let overview = await connectionsOverview(m.ctx);
    expect(overview.rows.find((r) => r.key === 'presenter_video')).toMatchObject({ role: 'AI presenter', mode: 'simulated' });
    expect(overview.credentials.filter((c) => c.connection === 'presenter_video').map((c) => c.provider).sort()).toEqual(['higgsfield', 'higgsfield_webhook', 'xai']);
    await saveCredential(m.ctx, 'xai', 'xai-test-key-0123456789abcdef');
    overview = await connectionsOverview(m.ctx);
    expect(overview.rows.find((r) => r.key === 'presenter_video')).toMatchObject({ mode: 'live', label: 'Grok (xAI)', source: 'workspace' });
    expect(JSON.stringify(overview)).not.toContain('xai-test-key-0123456789abcdef');
    // The local renderer keeps its own row.
    expect(overview.rows.find((r) => r.key === 'video')).toBeTruthy();
    // Settings still validate the dollar rate (owner only, positive).
    await expect(updateSettings(m.ctx, { presenterVideo: { usdRate: -1 } })).rejects.toMatchObject({ code: 'invalid' });
    await drainAll(m.ctx, m.clock);
  }, 120_000);
});
