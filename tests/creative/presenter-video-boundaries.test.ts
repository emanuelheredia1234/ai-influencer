/**
 * Realistic presenter boundaries (presenter-video design §4.2, §6.2, §11, §14): tenancy (another
 * workspace can neither read nor drive these generations), the sample workspace (never resolves a
 * key, never calls a provider), an approved look bound to its provider (a missing key blocks, the
 * face is never made elsewhere), and the presenter-shot rules in drafting and at approval.
 */
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem, withWorkspace } from '@/db/client';
import { presenterGenerations, presenterVersions } from '@/db/schema';
import { readAsset, updateSettings } from '@/server/core';
import {
  approveRealisticLook,
  approveScript,
  createPresenterVersion,
  draftScript,
  editScript,
  getPresenterGeneration,
  getRealisticLook,
  getRenderPresenterClips,
  listLookOptions,
  listPresenterGenerations,
  lookOf,
  pickLookFront,
  requestLookCandidates,
  requestRender,
  resolveUnknownGeneration,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  startRealisticLook,
} from '@/server/creative';
import { runPresenterGenerationJob } from '@/server/creative/presenter-generations';
import { resolveCredential } from '@/server/providers/credentials';
import { getPresenterVideoProvider } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { asRole, asSystem, createTestWorkspace } from '../helpers/factories';
import { setupMondayMap, useSimulatorRenderer } from './helpers';
import { APPEARANCE, STYLE_LINE, approvedSimulatedLook, finishedSimulatedLook, passLikenessModel, settleJobs, pointCampaignAt } from './presenter-helpers';

const ENV_KEYS = ['XAI_API_KEY', 'HIGGSFIELD_API_KEY'] as const;

describe('creative: realistic presenter boundaries', () => {
  useTestDb();
  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    setPresenterProviderOverrides(null);
    setVideoRendererOverride(null);
  });

  it('another workspace can neither read nor drive these generations, looks or clips', async () => {
    const a = await setupMondayMap({ name: 'Studio A' });
    setPresenterProviderOverrides({ stillClips: true });
    await useSimulatorRenderer();
    const version = await approvedSimulatedLook(a, { voice: false });
    const rev = await approveScript(a.ctx, (await draftScript(a.ctx, a.worked.id)).id);
    const { render } = await requestRender(a.ctx, rev.id);
    await settleJobs(a);
    const mine = await listPresenterGenerations(a.ctx);
    expect(mine.length).toBeGreaterThan(0);
    const generation = mine[0]!;
    const still = mine.find((g) => g.purpose === 'candidates')!.outputAssetIds[0]!;

    const b = await createTestWorkspace({ name: 'Studio B', now: a.clock.now });
    expect(await getPresenterGeneration(b.ctx, generation.id)).toBeNull();
    expect(await listPresenterGenerations(b.ctx)).toEqual([]);
    await expect(resolveUnknownGeneration(b.ctx, generation.id, { kind: 'keep_cost' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(getRealisticLook(b.ctx, version.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(requestLookCandidates(b.ctx, version.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(pickLookFront(b.ctx, version.id, still)).rejects.toMatchObject({ code: 'not_found' });
    await expect(approveRealisticLook(b.ctx, version.id, { attestLikeness: true })).rejects.toMatchObject({ code: 'not_found' });
    await expect(getRenderPresenterClips(b.ctx, render.id)).rejects.toMatchObject({ code: 'not_found' });
    // Its stills are refused (and the refusal is logged).
    await expect(readAsset(b.ctx, still, { purpose: 'stream' })).rejects.toMatchObject({ code: 'forbidden' });
    // A job of B cannot drive A's generation.
    const run = { signal: new AbortController().signal, isCancelRequested: () => false, attempt: 1 };
    expect(await runPresenterGenerationJob(asSystem(b.ctx), { generationId: generation.id }, run)).toMatchObject({ status: 'failed' });
    // Row-level security: B's scope sees no generation at all, even unfiltered.
    expect(await withWorkspace(b.ctx.workspaceId, (tx) => tx.select().from(presenterGenerations))).toEqual([]);
    // A is untouched.
    expect(await getPresenterGeneration(a.ctx, generation.id)).toMatchObject({ status: generation.status });
  }, 120_000);

  it('the sample workspace never resolves a key and never calls a provider, even with deployment keys set', async () => {
    process.env.XAI_API_KEY = 'xai-deployment-key-0123456789';
    process.env.HIGGSFIELD_API_KEY = '0f3c2a6e-1d2b-4c5d-9e8f-0a1b2c3d4e5f:hf_deployment_secret';
    const calls: string[] = [];
    const spy = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      throw new Error('No network in the sample workspace.');
    }) as typeof fetch;

    // The deployment's own workspace would see the keys (contrast), with a real model for the likeness check.
    const own = await createTestWorkspace({ name: 'Own studio' });
    setPresenterProviderOverrides({ likenessModel: passLikenessModel });
    expect((await listLookOptions(own.ctx)).choices).toEqual(['higgsfield', 'xai']);

    const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
    setPresenterProviderOverrides({ fetch: spy, stillClips: true });
    expect(await resolveCredential(m.ctx, 'xai')).toBeNull();
    expect(await resolveCredential(m.ctx, 'higgsfield')).toBeNull();
    const options = await listLookOptions(m.ctx);
    expect(options.choices).toEqual(['simulator']);
    expect(options.voice).toBe('simulator');
    await expect(getPresenterVideoProvider(m.ctx, 'xai')).rejects.toMatchObject({ code: 'presenter_provider_unavailable' });
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await expect(startRealisticLook(m.ctx, draft.id, { provider: 'higgsfield', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({
      code: 'presenter_provider_unavailable',
    });

    // The whole flow runs on the simulator.
    await useSimulatorRenderer();
    await approvedSimulatedLook(m);
    const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
    await requestRender(m.ctx, rev.id);
    await settleJobs(m);
    const generations = await listPresenterGenerations(m.ctx);
    expect(generations.length).toBeGreaterThan(5);
    expect(generations.every((g) => g.provider === 'simulator' && g.status === 'succeeded')).toBe(true);
    expect(calls).toEqual([]);
  }, 120_000);

  it('an approved look is bound to its provider: without that key the render is blocked, never made elsewhere', async () => {
    const m = await setupMondayMap();
    setPresenterProviderOverrides({ stillClips: true });
    await useSimulatorRenderer();
    // A finished look, re-labelled as made with Higgsfield (its stills stand in), then approved.
    const version = await finishedSimulatedLook(m, { voice: false });
    const handle = lookOf(version)!;
    const higgsfield = { ...handle, provider: 'higgsfield', identity: { kind: 'reference_set' }, models: { image: 'higgsfield-ai/soul/v2/standard', video: 'wan/v2.6/image-to-video', videoSilent: 'kling-video/v3.0/pro/image-to-video' }, seed: 4242 };
    await withSystem((tx) =>
      tx
        .update(presenterVersions)
        .set({ renderingSettings: { ...version.renderingSettings, presenterVideo: higgsfield } })
        .where(eq(presenterVersions.id, version.id)),
    );
    await approveRealisticLook(m.ctx, version.id, { attestLikeness: true });
    await pointCampaignAt(m, version.id);
    const draft = await draftScript(m.ctx, m.worked.id);
    // No voice: the shots are silent and the captions carry the words.
    expect(draft.storyboard.filter((s) => s.visual.kind === 'presenter_shot').map((s) => s.visual.presenter?.speech)).toEqual(['silent', 'silent']);
    const rev = await approveScript(m.ctx, draft.id);
    await expect(requestRender(m.ctx, rev.id)).rejects.toMatchObject({ code: 'presenter_provider_unavailable', message: expect.stringContaining('never switched to another service') });
    // Nothing was reserved or generated for it.
    expect(await listPresenterGenerations(m.ctx, { purpose: 'clip' })).toEqual([]);
  }, 120_000);

  it('a workspace not in US dollars needs the owner\'s dollar rate: without it every presenter quote is a missing-quote hold', async () => {
    const m = await setupMondayMap({ settings: { currency: 'EUR' } });
    setPresenterProviderOverrides({ stillClips: true });
    await useSimulatorRenderer();
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const refused = await requestLookCandidates(m.ctx, draft.id);
    expect(refused).toMatchObject({ generations: [], hold: { code: 'missing_quote' } });
    expect(await listPresenterGenerations(m.ctx)).toEqual([]);

    // The owner sets the rate (owner only): quotes convert, rounded up, with a 3 % buffer on reservations.
    await expect(updateSettings(asRole(m.ctx, 'editor'), { presenterVideo: { usdRate: 0.92 } })).rejects.toMatchObject({ code: 'forbidden' });
    const settings = await updateSettings(m.ctx, { presenterVideo: { usdRate: 0.92 } });
    const withRate = { ...m.ctx, workspace: { ...m.ctx.workspace, settings } };
    const queued = await requestLookCandidates(withRate, draft.id);
    // $0.20 reserved (with the 25 % margin) × 0.92 × 1.03 → 19 cents of a euro.
    expect(queued.generations[0]).toMatchObject({ quotedMinor: 19 });
    expect((await getRealisticLook(withRate, draft.id)).draft?.provider).toBe('simulator');
  }, 120_000);

  it('drafting keeps presenter shots to the hook and the call to action; the approval gate holds the rules', async () => {
    const m = await setupMondayMap();
    setPresenterProviderOverrides({ stillClips: true });
    const version = await approvedSimulatedLook(m, { voice: false });
    const draft = await draftScript(m.ctx, m.worked.id);
    const shots = () => draft.storyboard.filter((s) => s.visual.kind === 'presenter_shot');
    expect(shots().map((s) => s.id)).toEqual(['s1', draft.storyboard.at(-1)!.id]);

    // An edit that makes a page scene a presenter shot, and stretches the hook to 12 s, is put back in line.
    const scenes = draft.storyboard.map((s, i) =>
      i === 1
        ? { ...s, visual: { kind: 'presenter_shot' as const, presenter: { framing: 'medium' as const, camera: 'static' as const, action: 'nods' as const, speech: 'silent' as const } } }
        : i === 0
          ? { ...s, endMs: s.startMs + 12_000 }
          : s,
    );
    const edited = await editScript(m.ctx, draft.id, { scenes });
    expect(edited.storyboard[1]!.visual.kind).toBe('presenter_card');
    expect(edited.storyboard[1]!.visual.presenter).toBeUndefined();
    expect(edited.storyboard[0]!.endMs - edited.storyboard[0]!.startMs).toBe(8_000);
    expect(edited.changeNote).toContain('captions-only presenter card');

    // A shot that states the price is turned into a card, too.
    const priced = edited.storyboard.map((s, i, all) => (i === all.length - 1 ? { ...s, line: 'Preview Monday Map for $12.' } : s));
    const third = await editScript(m.ctx, edited.id, { scenes: priced });
    expect(third.storyboard.at(-1)!.visual.kind).toBe('presenter_card');

    // The gate: once the creative's presenter has no realistic look, its shots cannot be approved.
    expect(third.storyboard[0]!.visual.kind).toBe('presenter_shot');
    await pointCampaignAt(m, m.nora.version.id);
    await expect(approveScript(m.ctx, third.id)).rejects.toMatchObject({ code: 'presenter_shot' });
    await pointCampaignAt(m, version.id);
    expect((await approveScript(m.ctx, third.id)).status).toBe('approved');
  }, 120_000);
});
