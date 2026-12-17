/**
 * Realistic AI presenter, end to end with the simulator (presenter-video design §14,
 * integration): the look wizard to approval with the likeness and voice grants; a render with
 * two presenter shots through preparing → clips → render.run → quality items → approval; the
 * budget's reservations and settlements; and a second render that reuses both clips at no cost.
 * Runs on real Postgres when TEST_DATABASE_URL is set, otherwise on the embedded database.
 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, ledgerEntries, rightsGrants } from '@/db/schema';
import { getAsset, getBudgetSummary, getValidApproval, readAsset } from '@/server/core';
import {
  approveRealisticLook,
  approveRender,
  approveScript,
  draftScript,
  editScript,
  finalizeRealisticLook,
  getQualityReview,
  getRealisticLook,
  getRender,
  getRenderPresenterClips,
  HUMAN_ITEMS,
  listLookOptions,
  listPresenterGenerations,
  lookOf,
  pickLookFront,
  presenterVersionHash,
  PRESENTER_HUMAN_ITEMS,
  requestLookCandidates,
  requestLookPortraitSet,
  requestLookTraining,
  requestLookViews,
  requestLookVoiceSample,
  requestRender,
  runQualityCheck,
  setChecklistItem,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  startRealisticLook,
  getPresenterVersion,
  createPresenterVersion,
} from '@/server/creative';
import { detectFfmpeg, probeVideo } from '@/server/media';
import { settingsHash } from '@/server/providers/presenter-video';
import { createLink } from '@/server/traffic';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { setupMondayMap, useSimulatorRenderer, type MondayMap } from './helpers';
import { APPEARANCE, STYLE_LINE, approvedSimulatedLook, settleJobs } from './presenter-helpers';

const hasFfmpeg = (await detectFfmpeg()).ok;

async function reservationsOf(m: MondayMap) {
  return withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, m.ctx.workspaceId)));
}

async function link(m: MondayMap, creativeId: string) {
  return createLink(m.ctx, {
    campaignId: m.campaign.id,
    creativeId,
    placementCode: 'P1',
    channel: 'tiktok',
    destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
    destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
  });
}

describe('creative: realistic presenter with the simulator', () => {
  useTestDb({ postgres: true });
  afterEach(() => {
    setVideoRendererOverride(null);
    setPresenterProviderOverrides(null);
  });

  it('runs the look wizard to approval, with the likeness attestation and the voice grant, quoting and settling every step', async () => {
    const m = await setupMondayMap();
    const options = await listLookOptions(m.ctx);
    // No Higgsfield or xAI key here: the simulator is the one choice.
    expect(options.choices).toEqual(['simulator']);
    expect(options.voice).toBe('simulator');

    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Realistic look' });
    // The look is made by the wizard only: an edit cannot write one in.
    await expect(createPresenterVersion(m.ctx, m.nora.presenter.id, { renderingSettings: { presenterVideo: { v: 1 } } })).rejects.toMatchObject({ code: 'invalid' });
    // Editors draft; the look is the owner's call.
    await expect(startRealisticLook(asRole(m.ctx, 'editor'), draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({ code: 'forbidden' });
    // A real person, or no adult, is refused before anything is paid for.
    await expect(startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: 'Adult woman who looks like Taylor Swift', styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({ code: 'real_person_reference' });
    await expect(startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: 'Dark bob haircut, green sweater', styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({ code: 'not_adult' });
    // Only a service this workspace can use.
    await expect(startRealisticLook(m.ctx, draft.id, { provider: 'xai', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null })).rejects.toMatchObject({ code: 'presenter_provider_unavailable' });

    const before = (await getBudgetSummary(m.ctx))!;
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: { voiceId: 'sim-calm' } });

    // Candidates: four simulated portraits at the shadow price ($0.04 each), reserved with the 25 % margin.
    const candidates = await requestLookCandidates(m.ctx, draft.id);
    expect(candidates.hold).toBeNull();
    expect(candidates.generations).toHaveLength(1);
    expect(candidates.generations[0]).toMatchObject({ status: 'reserved', provider: 'simulator', operation: 'portrait_candidates', quotedMinor: 20, attemptNo: 1 });
    expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 20);
    await settleJobs(m);

    let look = await getRealisticLook(m.ctx, draft.id);
    expect(look.candidates).toHaveLength(4);
    const [candidate] = look.generations.filter((g) => g.purpose === 'candidates');
    expect(candidate).toMatchObject({ status: 'succeeded', costBasis: 'modeled', actualMinor: 16 });
    // Generated stills are private.
    for (const c of look.candidates) expect((await getAsset(m.ctx, c.assetId))).toMatchObject({ kind: 'presenter_still', publicOk: false, mime: 'image/png' });

    // Only a generated still of this look can be the front.
    await expect(pickLookFront(m.ctx, draft.id, m.sample.asset.id)).rejects.toMatchObject({ code: 'invalid' });
    await pickLookFront(m.ctx, draft.id, look.candidates[1]!.assetId);
    const views = await requestLookViews(m.ctx, draft.id);
    expect(views.generations.map((g) => g.purpose)).toEqual(['side', 'keyframe', 'keyframe']);
    // Asked again while they are being made: nothing is paid twice.
    expect((await requestLookViews(m.ctx, draft.id)).skipped).toEqual(['side', 'close_up', 'medium']);
    await settleJobs(m);

    const sample = await requestLookVoiceSample(m.ctx, draft.id);
    expect(sample.error).toBeNull();
    look = await getRealisticLook(m.ctx, draft.id);
    expect(look.draft?.voiceSample).toMatchObject({ durationMs: expect.any(Number) });
    expect(look.views.side && look.views.close_up && look.views.medium).toBeTruthy();
    expect(look.canFinalize).toBe(true);

    look = await finalizeRealisticLook(m.ctx, draft.id);
    const handle = lookOf(look.version)!;
    expect(handle).toMatchObject({ provider: 'simulator', identity: { kind: 'simulated' }, voice: { kind: 'preset', provider: 'simulator', voiceId: 'sim-calm' }, resolution: '720p', aspectRatio: '9:16' });
    expect(handle.references.map((r) => r.role)).toEqual(['front', 'side']);
    expect(Object.keys(handle.keyframes).sort()).toEqual(['close_up', 'medium']);
    expect(look.version).toMatchObject({ voiceMode: 'licensed_voice', appearance: APPEARANCE });
    expect(look.version.referenceAssetIds).toHaveLength(4);
    expect(look.settingsHash).toBe(settingsHash(handle));

    // Approval needs the likeness attestation and, with a voice, the voice grant.
    await expect(approveRealisticLook(m.ctx, draft.id, { attestLikeness: false as unknown as true })).rejects.toMatchObject({ code: 'invalid' });
    await expect(approveRealisticLook(m.ctx, draft.id, { attestLikeness: true })).rejects.toMatchObject({ code: 'invalid' });
    const approved = await approveRealisticLook(m.ctx, draft.id, { attestLikeness: true, attestVoice: true, note: 'Looks like nobody I know.' });
    expect(approved.status).toBe('approved');
    const grants = await withSystem((tx) => tx.select().from(rightsGrants).where(and(eq(rightsGrants.workspaceId, m.ctx.workspaceId), eq(rightsGrants.subjectId, draft.id))));
    expect(grants.map((g) => [g.subjectType, g.status]).sort()).toEqual([
      ['likeness', 'active'],
      ['voice', 'active'],
    ]);
    const likeness = grants.find((g) => g.subjectType === 'likeness')!;
    expect(likeness).toMatchObject({ grantor: 'Owner (generated fictional likeness)', allowedUse: "AI presenter in this workspace's promotions, disclosed as AI" });
    expect(likeness.detail).toMatchObject({ attestation: expect.stringContaining('not meant to resemble any real person'), provider: 'simulator', subjectType: 'presenter_version' });
    expect(approved).toMatchObject({ likenessGrantId: likeness.id, voiceGrantId: grants.find((g) => g.subjectType === 'voice')!.id });
    // The approval binds to the profile hash, which covers the identity handle.
    const pv = (await getPresenterVersion(m.ctx, draft.id))!;
    expect(await getValidApproval(m.ctx, 'presenter_version', draft.id, presenterVersionHash(pv.presenter, pv.version))).not.toBeNull();
    await expect(pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId)).rejects.toMatchObject({ code: 'conflict' });

    // Every step was settled at its modeled cost: nothing stays reserved.
    const generations = await listPresenterGenerations(m.ctx, { presenterVersionId: draft.id });
    expect(generations.every((g) => g.status === 'succeeded')).toBe(true);
    const spent = generations.reduce((sum, g) => sum + (g.actualMinor ?? 0), 0);
    const after = (await getBudgetSummary(m.ctx))!;
    expect(after.reservedMinor).toBe(before.reservedMinor);
    expect(after.spentMinor - before.spentMinor).toBe(spent);
    // Candidates 16, side view and two keyframes 8 each (input + output image), the voice sample 1.
    expect(spent).toBe(16 + 8 + 8 + 8 + 1);
    const settled = (await reservationsOf(m)).filter((r) => r.taskKey.startsWith('pgen:'));
    expect(settled).toHaveLength(generations.length);
    expect(settled.every((r) => r.status === 'settled' && r.presenterId === m.nora.presenter.id)).toBe(true);
  }, 120_000);

  it('trains an identity (Soul ID path, simulated): kept portraits, then keyframes made from the trained identity', async () => {
    const m = await setupMondayMap();
    const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, {});
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    await requestLookCandidates(m.ctx, draft.id);
    await settleJobs(m);
    let look = await getRealisticLook(m.ctx, draft.id);
    await pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId);
    await expect(requestLookTraining(m.ctx, draft.id, { assetIds: look.candidates.slice(0, 2).map((c) => c.assetId) })).rejects.toMatchObject({ code: 'invalid' });
    const set = await requestLookPortraitSet(m.ctx, draft.id);
    expect(set.generations[0]).toMatchObject({ operation: 'portrait_set', purpose: 'portrait_set' });
    await settleJobs(m);
    look = await getRealisticLook(m.ctx, draft.id);
    expect(look.candidates).toHaveLength(8);
    const training = await requestLookTraining(m.ctx, draft.id, { assetIds: look.candidates.map((c) => c.assetId) });
    // A Soul ID costs $2.50 (shadow price), reserved with the margin.
    expect(training.generations[0]).toMatchObject({ operation: 'identity_training', quotedMinor: 313 });
    await settleJobs(m);
    look = await getRealisticLook(m.ctx, draft.id);
    expect(look.generations.find((g) => g.purpose === 'training')).toMatchObject({ status: 'succeeded', actualMinor: 250, outputAssetIds: [] });
    expect(look.draft?.soul).toMatchObject({ customReferenceId: expect.stringMatching(/^simref-/), strength: 1 });
    // Keyframes are now made from the trained identity.
    const views = await requestLookViews(m.ctx, draft.id, { views: ['close_up', 'medium'] });
    expect(views.generations.map((g) => (g.opSpec as { soul?: unknown }).soul)).toEqual([expect.objectContaining({ customReferenceId: look.draft!.soul!.customReferenceId }), expect.anything()]);
    await settleJobs(m);
    look = await finalizeRealisticLook(m.ctx, draft.id);
    expect(lookOf(look.version)!.provenance.generationIds).toContain(look.generations.find((g) => g.purpose === 'training')!.id);
    // A new front is a new face: the trained identity no longer applies.
    await pickLookFront(m.ctx, draft.id, look.candidates[1]!.assetId);
    expect((await getRealisticLook(m.ctx, draft.id)).draft?.soul).toBeNull();
    expect((await getRealisticLook(m.ctx, draft.id)).look).toBeNull();
  }, 120_000);

  it.skipIf(!hasFfmpeg)('composes the clips with the local FFmpeg renderer: the presenter on screen, the voice in the soundtrack', async () => {
    const m = await setupMondayMap();
    await approvedSimulatedLook(m);
    const draft = await draftScript(m.ctx, m.worked.id);
    // A short cut: the hook, the offer card and the call to action.
    const short = await editScript(m.ctx, draft.id, { scenes: [draft.storyboard[0]!, draft.storyboard.at(-2)!, draft.storyboard.at(-1)!] });
    expect(short.storyboard.map((s) => s.visual.kind)).toEqual(['presenter_shot', 'offer_card', 'presenter_shot']);
    const rev = await approveScript(m.ctx, short.id);
    const { render } = await requestRender(m.ctx, rev.id);
    await settleJobs(m);
    const done = (await getRender(m.ctx, render.id))!;
    expect(done).toMatchObject({ status: 'succeeded', provider: 'local_ffmpeg', width: 1080, height: 1920 });
    const { bytes } = await readAsset(m.ctx, done.videoAssetId!, { purpose: 'test' });
    const probe = probeVideo(bytes);
    expect(Math.abs(probe.durationMs - short.storyboard.at(-1)!.endMs)).toBeLessThan(150);
    expect(probe.audio).toBeTruthy();
    // A video with a simulated presenter is simulated as a whole: never published, and the review says why.
    expect(done.settings).toMatchObject({ simulated: true, presenterSimulated: true });
    const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
    const byKey = new Map(review.checklist.map((c) => [c.key, c]));
    expect(byKey.get('presenter_settings_match')!.status).toBe('pass');
    expect(byKey.get('disclosure_frame0')!.status).toBe('pass');
    expect(byKey.get('audio_track')!.status).toBe('pass');
    expect(byKey.get('real_render')).toMatchObject({ status: 'fail', note: expect.stringContaining('presenter clips are simulated') });
  }, 240_000);

  it.skipIf(!hasFfmpeg)(
    'renders two presenter shots: preparing → clips → render.run → quality items → approval; a second render reuses both clips at no cost',
    async () => {
      // The sample workspace may approve a simulated video (it is never published), so the whole path runs.
      const m = await setupMondayMap({ isDemo: true, name: 'Demo studio' });
      await useSimulatorRenderer();
      const version = await approvedSimulatedLook(m);
      const look = lookOf(version)!;

      // Drafting: the hook and the call to action become presenter shots; page scenes get voice-over.
      const draft = await draftScript(m.ctx, m.worked.id);
      const shots = draft.storyboard.filter((s) => s.visual.kind === 'presenter_shot');
      expect(shots.map((s) => s.id)).toEqual([draft.storyboard[0]!.id, draft.storyboard.at(-1)!.id]);
      expect(shots[0]!.visual.presenter).toMatchObject({ framing: 'close_up', speech: 'lip_sync' });
      expect(shots[1]!.visual.presenter).toMatchObject({ framing: 'medium', speech: 'lip_sync' });
      for (const s of shots) {
        expect(s.endMs - s.startMs).toBeGreaterThanOrEqual(2_000);
        expect(s.endMs - s.startMs).toBeLessThanOrEqual(8_000);
        expect(s.claimIds).toEqual([]);
        expect(s.showsPrice).toBe(false);
        // The simulator speaks its own shots (like xAI): no voice line for them.
        expect(s.voiceLine).toBeUndefined();
      }
      const narrated = draft.storyboard.filter((s) => s.visual.kind !== 'presenter_shot' && s.line);
      expect(narrated.length).toBeGreaterThan(0);
      for (const s of narrated) expect(s.voiceLine).toMatchObject({ assetId: expect.stringMatching(/^ast_/), durationMs: expect.any(Number) });
      expect(draft.storyboard.at(-2)).toMatchObject({ visual: { kind: 'offer_card' } });
      const rev = await approveScript(m.ctx, draft.id);

      const before = (await getBudgetSummary(m.ctx))!;
      const { render, blocked } = await requestRender(m.ctx, rev.id);
      expect(blocked).toBe(false);
      expect(render.status).toBe('preparing');
      expect(render.settings).toMatchObject({ compositionCostMinor: 0, containsGeneratedPerson: true });
      const entries = render.settings.presenterClips as { sceneId: string; generationId: string; costBasis: string; settingsHash: string }[];
      expect(entries.map((e) => e.sceneId)).toEqual(shots.map((s) => s.id));
      expect(entries.every((e) => e.costBasis === 'pending' && e.settingsHash === settingsHash(look))).toBe(true);
      // Each clip is quoted and reserved on its own: 3 s at $0.08 plus 25 % = 30 cents.
      const clipReservations = (await reservationsOf(m)).filter((r) => entries.some((e) => r.taskKey === `pgen:${e.generationId}`));
      expect(clipReservations.map((r) => [r.status, r.estimateMaxMinor, r.creativeId])).toEqual([
        ['active', 30, m.worked.id],
        ['active', 30, m.worked.id],
      ]);
      expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor + 60);
      // Asked again while it prepares: the same render.
      expect((await requestRender(m.ctx, rev.id)).render.id).toBe(render.id);

      await settleJobs(m);
      const done = (await getRender(m.ctx, render.id))!;
      expect(done.status).toBe('succeeded');
      const clips = await getRenderPresenterClips(m.ctx, render.id);
      expect(clips.map((c) => [c.generation?.status, c.generation?.costBasis, c.generation?.actualMinor, c.reused])).toEqual([
        ['succeeded', 'modeled', 24, false],
        ['succeeded', 'modeled', 24, false],
      ]);
      for (const c of clips) {
        const file = (await getAsset(m.ctx, c.generation!.outputAssetIds[0]!))!;
        expect(file).toMatchObject({ kind: 'presenter_clip', mime: 'video/mp4', publicOk: false, width: 720, height: 1280 });
        expect(c.generation!.stillAssetIds).toHaveLength(3);
      }
      // Clip costs settled on their own reservations; composing cost nothing.
      expect(done).toMatchObject({ actualCostMinor: 48 });
      expect(done.settings).toMatchObject({ simulated: true, presenterSimulated: true, costBasis: 'modeled' });
      expect((done.settings.presenterClips as { costBasis: string }[]).map((e) => e.costBasis)).toEqual(['modeled', 'modeled']);
      const after = (await getBudgetSummary(m.ctx))!;
      expect([after.reservedMinor, after.spentMinor - before.spentMinor]).toEqual([before.reservedMinor, 48]);
      const ledger = await withSystem((tx) => tx.select().from(ledgerEntries).where(and(eq(ledgerEntries.workspaceId, m.ctx.workspaceId), eq(ledgerEntries.kind, 'production'))));
      expect(ledger.filter((l) => clipReservations.some((r) => l.dedupeKey === `reservation:${r.id}`)).map((l) => l.amountMinor)).toEqual([-24, -24]);
      // The video's soundtrack carries the presenter's voice.
      const video = (await getAsset(m.ctx, done.videoAssetId!))!;
      expect(video.meta).toMatchObject({ containsGeneratedPerson: true, simulated: true });

      // Quality review: the settings check passed; the continuity item carries references and stills.
      const review = (await getQualityReview(m.ctx, { renderId: render.id }))!;
      const byKey = new Map(review.checklist.map((c) => [c.key, c]));
      expect(byKey.get('presenter_settings_match')).toMatchObject({ status: 'pass', automated: true });
      expect(byKey.get('disclosure_frame0')).toMatchObject({ status: 'pass' });
      const continuity = byKey.get('presenter_continuity')!;
      expect(continuity).toMatchObject({ status: 'pending', automated: false, label: 'Face, hair, clothes and voice match the approved character references' });
      const evidence = continuity.evidence!.assetIds;
      for (const ref of [...look.references.map((r) => r.assetId), look.keyframes.close_up!.assetId, look.keyframes.medium!.assetId]) expect(evidence).toContain(ref);
      for (const c of clips) for (const still of c.generation!.stillAssetIds) expect(evidence).toContain(still);
      expect(byKey.get('presenter_speech_matches_line')).toMatchObject({ status: 'pending' });

      // Approval waits for every human item, the presenter ones included.
      await link(m, m.worked.id);
      await runQualityCheck(m.ctx, render.id);
      const reviewed = (await getQualityReview(m.ctx, { renderId: render.id }))!;
      for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, reviewed.id, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
      await expect(approveRender(m.ctx, render.id)).rejects.toMatchObject({ code: 'not_approved' });
      for (const h of PRESENTER_HUMAN_ITEMS) await setChecklistItem(m.ctx, reviewed.id, { key: h.key, status: 'pass', note: 'Same face and voice as the references.' });
      const approvedRender = await approveRender(m.ctx, render.id);
      expect(approvedRender.status).toBe('succeeded');
      expect((await getAsset(m.ctx, done.videoAssetId!))!.publicOk).toBe(true);
      // The raw clips stay private: only the composed, approved video is public.
      for (const c of clips) expect((await getAsset(m.ctx, c.generation!.outputAssetIds[0]!))!.publicOk).toBe(false);

      // A second render of the same revision reuses both clips: no new generation, nothing reserved or spent.
      const generationsBefore = await listPresenterGenerations(m.ctx, { purpose: 'clip' });
      const again = await requestRender(m.ctx, rev.id);
      expect(again.render.status).toBe('queued');
      expect((again.render.settings.presenterClips as { costBasis: string; generationId: string }[]).map((e) => [e.costBasis, e.generationId])).toEqual(
        entries.map((e) => ['reused', e.generationId]),
      );
      expect((await getBudgetSummary(m.ctx))!.reservedMinor).toBe(before.reservedMinor);
      await settleJobs(m);
      const second = (await getRender(m.ctx, again.render.id))!;
      expect(second).toMatchObject({ status: 'succeeded', actualCostMinor: 0 });
      expect((await listPresenterGenerations(m.ctx, { purpose: 'clip' })).length).toBe(generationsBefore.length);
      expect((await getBudgetSummary(m.ctx))!.spentMinor).toBe(after.spentMinor);
      // Same clips, same soundtrack: the same input hash.
      expect(second.settings.inputHash).toBe(done.settings.inputHash);
      expect((await getRenderPresenterClips(m.ctx, second.id)).every((c) => c.reused)).toBe(true);
    },
    240_000,
  );
});

