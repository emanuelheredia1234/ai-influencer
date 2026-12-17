/**
 * The realistic presenter's console pages, rendered as the server sends them:
 *
 * - /app/presenters/[id] walks the look wizard on the simulator (the only service offered with
 *   no key): describe, candidate faces, keyframes, voice sample, review with the settings hash and
 *   the provenance, the attestations, then the approved look bound to its service; every paid
 *   step's button carries its quote; an unknown outcome gets the owner's three choices;
 * - the renders tab's presenter shots: status, cost with how it is known (billed, quoted,
 *   modeled, reused), and the owner's choices when a shot was not made;
 * - the continuity item puts each clip's stills beside the approved keyframe it started from.
 */
import { load } from 'cheerio';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withSystem } from '@/db/client';
import { presenterGenerations } from '@/db/schema';
import { DEFAULT_WORKSPACE_SETTINGS, type StoryboardScene } from '@/db/types';
import type { Ctx } from '@/server/core';
import {
  approveRealisticLook,
  createPresenterVersion,
  finalizeRealisticLook,
  getRealisticLook,
  LIKENESS_ATTESTATION,
  pickLookFront,
  requestLookCandidates,
  requestLookViews,
  requestLookVoiceSample,
  setPresenterProviderOverrides,
  setVideoRendererOverride,
  startRealisticLook,
  VOICE_ATTESTATION,
  type PresenterGeneration,
  type RenderPresenterClip,
  type ScriptRevision,
} from '@/server/creative';
import type { IdentityHandle } from '@/server/providers/presenter-video';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { html } from '../ui/render';
import { setupMondayMap } from './helpers';
import { APPEARANCE, STYLE_LINE, settleJobs } from './presenter-helpers';

const current = vi.hoisted(() => ({ ctx: null as Ctx | null }));
vi.mock('@/app/(studio)/app/_lib/ctx', () => ({ getPageCtx: async () => current.ctx! }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/navigation', async (original) => ({ ...(await original<typeof import('next/navigation')>()), useRouter: () => ({ refresh: () => undefined }) }));

const { default: PresenterPage } = await import('@/app/(studio)/app/presenters/[id]/page');
const { PresenterClips } = await import('@/app/(studio)/app/campaigns/[id]/presenter-clips');
const { ContinuityEvidence } = await import('@/app/(studio)/app/campaigns/[id]/renders-tab');

const text = ($: ReturnType<typeof load>, selector = 'body') => $(selector).text().replace(/\s+/g, ' ').trim();

describe('/app/presenters/[id]: the realistic look wizard', () => {
  useTestDb();
  afterEach(() => {
    setVideoRendererOverride(null);
    setPresenterProviderOverrides(null);
  });

  it('offers the simulator only without keys, quotes every paid step, and ends with the look bound to its service', async () => {
    const m = await setupMondayMap();
    current.ctx = m.ctx;
    const id = m.nora.presenter.id;
    const page = async (query: Record<string, string> = {}) => load(html(await PresenterPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) })));
    const draft = await createPresenterVersion(m.ctx, id, { changeNote: 'Realistic look' });

    // 1. Describe: only a service with a key may be chosen; without keys that is the simulator.
    let $ = await page();
    expect($('form[aria-label="Describe the realistic look"]')).toHaveLength(1);
    expect($('input[name="provider"][value="simulator"]').attr('disabled')).toBeUndefined();
    expect($('input[name="provider"][value="simulator"]').attr('checked')).toBeDefined();
    for (const live of ['higgsfield', 'xai']) expect($(`input[name="provider"][value="${live}"]`).attr('disabled'), live).toBeDefined();
    expect(text($)).toContain('Add a Higgsfield API key (key ID:secret) on Settings → Connections to use it.');
    expect($('select[name="voiceId"] option').toArray().map((o) => $(o).attr('value'))).toEqual(['none', 'sim-calm', 'sim-bright']);

    // An editor sees no wizard controls: the look is the owner's call.
    current.ctx = asRole(m.ctx, 'editor');
    $ = await page();
    expect($('form[aria-label="Describe the realistic look"]')).toHaveLength(0);
    current.ctx = m.ctx;

    // 2. Faces: the paid step names what it reserves before anything is sent.
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: { voiceId: 'sim-calm' } });
    $ = await page();
    expect(text($)).toContain('Make 4 candidate faces');
    expect(text($)).toContain('Reserves up to $0.20 first.');
    await requestLookCandidates(m.ctx, draft.id);
    // While a step is being made, no new paid step can be started and the page refreshes itself. The
    // button stays (disabled, with its reason), so a closing dialog can give focus back to it.
    $ = await page();
    expect(text($)).toContain('Updating as each step finishes');
    const waiting = $('button').filter((_, el) => $(el).text().includes('Make 4 candidate faces'));
    expect(waiting.attr('aria-disabled')).toBe('true');
    expect(waiting.attr('aria-haspopup')).toBeUndefined();
    expect(text($)).toContain('Waiting for the step being made.');
    await settleJobs(m);
    $ = await page();
    expect($('form[aria-label="Pick the face"] input[name="assetId"]')).toHaveLength(4);
    expect($('img[alt="Candidate face 1"]').attr('src')).toMatch(/^\/api\/media\/ast_/);

    // 3. Keyframes, 4. the voice sample, 5. keep the stills.
    const look = await getRealisticLook(m.ctx, draft.id);
    await pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId);
    $ = await page();
    expect(text($)).toContain('Make the side view and keyframes');
    expect(text($)).toMatch(/Reserves up to \$0\.\d\d first\./);
    await requestLookViews(m.ctx, draft.id);
    await settleJobs(m);
    await requestLookVoiceSample(m.ctx, draft.id);
    $ = await page();
    expect($('form[aria-label="Keep these stills"]')).toHaveLength(1);
    expect($('audio source').attr('src')).toMatch(/^\/api\/media\/ast_/);
    await finalizeRealisticLook(m.ctx, draft.id);

    // Review: the service, the same face in every video, the settings hash, the provenance, the attestations.
    $ = await page();
    const finished = await getRealisticLook(m.ctx, draft.id);
    expect(text($)).toContain('Made with Simulator. The same face in every video.');
    expect(text($)).toContain('it is never remade by another service');
    expect(text($)).toContain(finished.settingsHash!);
    expect(text($, '#review')).toContain('Candidate faces, attempt 1');
    expect(text($, 'form[aria-label="Approve the character"]')).toContain(LIKENESS_ATTESTATION);
    expect(text($, 'form[aria-label="Approve the character"]')).toContain(VOICE_ATTESTATION);
    expect($('form[aria-label="Approve the character"] input[name="attestLikeness"]').attr('required')).toBeDefined();

    // Approved: the look is bound to its service, shown on the presenter page.
    await approveRealisticLook(m.ctx, draft.id, { attestLikeness: true, attestVoice: true });
    $ = await page();
    expect(text($)).toContain('A simulated realistic person (made without a key): the same face in every video, labeled as AI, never published.');
    expect(text($)).toContain('Draft a revision to change the look');
    expect($('form[aria-label="Approve the character"]')).toHaveLength(0);
  }, 180_000);

  it('asks the owner to resolve a paid request whose answer was lost, with three choices', async () => {
    const m = await setupMondayMap();
    current.ctx = m.ctx;
    const id = m.nora.presenter.id;
    const draft = await createPresenterVersion(m.ctx, id, { changeNote: 'Realistic look' });
    await startRealisticLook(m.ctx, draft.id, { provider: 'simulator', appearance: APPEARANCE, styleLine: STYLE_LINE, voice: null });
    const [g] = (await requestLookCandidates(m.ctx, draft.id)).generations;
    // As if the answer had been lost after the send (the job marks it so; set here directly).
    await withSystem((tx) => tx.update(presenterGenerations).set({ status: 'unknown', error: 'The answer was lost.', providerRequestId: null }).where(eq(presenterGenerations.id, g!.id)));
    const $ = load(html(await PresenterPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ generation: g!.id }) })));
    const card = text($, '#unknown');
    expect(card).toContain('A paid request may exist');
    expect(card).toContain('They are never sent again on their own');
    expect(card).toContain('It was not created');
    expect(card).toContain('Keep the quoted cost');
    expect($('#unknown input[name="providerRequestId"]')).toHaveLength(1);
    expect($(`#generation-${g!.id}`).attr('class')).toContain('border-violet');
  }, 120_000);
});

/* ───────────── the renders tab, from fixed records ───────────── */

const NOW = new Date('2026-12-16T18:00:00Z');

function generation(overrides: Partial<PresenterGeneration>): PresenterGeneration {
  return {
    id: 'pgen_aaaaaaaaaaaaaaaa',
    workspaceId: 'ws_aaaaaaaaaaaaaaaa',
    presenterId: 'pres_aaaaaaaaaaaaaaaa',
    presenterVersionId: 'pver_aaaaaaaaaaaaaaaa',
    provider: 'xai',
    operation: 'clip',
    purpose: 'clip',
    scriptRevisionId: 'scr_aaaaaaaaaaaaaaaa',
    sceneId: 's1',
    renderId: 'rnd_aaaaaaaaaaaaaaaa',
    outputKey: 'key',
    attemptNo: 1,
    idempotencyKey: 'ais.key.1',
    settingsHash: 'a'.repeat(64),
    opSpec: {},
    requestHash: '',
    requestBody: {},
    status: 'succeeded',
    providerRequestId: 'req-1',
    providerMeta: {},
    costReservationId: 'cres_aaaaaaaaaaaaaaaa',
    quotedMinor: 40,
    quoteBasis: 'xAI list price.',
    actualMinor: 32,
    costBasis: 'billed',
    billedMicroUsd: 320_000,
    outputAssetIds: ['ast_clipaaaaaaaaaaaa'],
    stillAssetIds: ['ast_still1aaaaaaaaa', 'ast_still2aaaaaaaaa', 'ast_still3aaaaaaaaa'],
    error: null,
    submitStartedAt: NOW,
    submittedAt: NOW,
    finishedAt: NOW,
    deadlineAt: null,
    jobId: 'job_aaaaaaaaaaaaaaaa',
    createdBy: 'Owner',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const SHOT = { framing: 'close_up', camera: 'slow_push_in', action: 'talks_to_camera', speech: 'lip_sync' } as const;
const scene = (id: string, kind: StoryboardScene['visual']['kind'], line: string, presenter?: StoryboardScene['visual']['presenter']): StoryboardScene => ({
  id,
  startMs: 0,
  endMs: 3000,
  onScreen: '',
  line,
  visual: { kind, ...(presenter ? { presenter } : {}) },
  claimIds: [],
});
const REVISION = {
  id: 'scr_aaaaaaaaaaaaaaaa',
  storyboard: [
    scene('s1', 'presenter_shot', 'Here is a quick tour of Monday Map.', SHOT),
    scene('s2', 'sample_page', 'Plan meals and errands together.'),
    scene('s3', 'presenter_shot', 'Tap the link in the post to preview Monday Map.', { ...SHOT, framing: 'medium', camera: 'static', action: 'gestures_down' }),
  ],
} as unknown as ScriptRevision;
const ctx = { workspace: { settings: { ...DEFAULT_WORKSPACE_SETTINGS } } } as unknown as Ctx;

describe('the renders tab: presenter shots', () => {
  it('shows each clip with its status, its cost and how that cost is known', () => {
    const clips: RenderPresenterClip[] = [
      { sceneId: 's1', clipKey: 'k1', reused: false, generation: generation({}) },
      { sceneId: 's3', clipKey: 'k3', reused: true, generation: generation({ id: 'pgen_bbbbbbbbbbbbbbbb', sceneId: 's3', provider: 'higgsfield', costBasis: 'quoted' }) },
    ];
    const $ = load(html(<PresenterClips ctx={ctx} campaignId="cmp_aaaaaaaaaaaaaaaa" attemptNo={1} renderStatus="succeeded" revision={REVISION} revisionApproved clips={clips} canEdit />));
    const body = text($);
    expect(body).toContain('Scene 1');
    expect(body).toContain('Close-up, slow push-in, talks to the camera; speaks the line.');
    expect(body).toMatch(/\$0\.32\s*Billed/);
    expect(body).toContain('Scene 3');
    expect(body).toMatch(/\$0\.00\s*Reused/);
    expect($('img[alt="Scene 1, still at 50 %"]').attr('src')).toBe('/api/media/ast_still2aaaaaaaaa');
    // Nothing to choose on a finished render.
    expect(body).not.toContain('Try this shot again');
  });

  it('a shot that was not made offers "Try this shot again" or "Use the name card instead"; an unknown one is resolved first', () => {
    const clips: RenderPresenterClip[] = [
      { sceneId: 's1', clipKey: 'k1', reused: false, generation: generation({ status: 'moderated', actualMinor: 0, costBasis: null, error: 'Stopped by the provider’s moderation.' }) },
      { sceneId: 's3', clipKey: 'k3', reused: false, generation: generation({ id: 'pgen_cccccccccccccccc', sceneId: 's3', status: 'unknown', actualMinor: null, costBasis: null }) },
    ];
    const $ = load(html(<PresenterClips ctx={ctx} campaignId="cmp_aaaaaaaaaaaaaaaa" attemptNo={2} renderStatus="blocked" revision={REVISION} revisionApproved clips={clips} canEdit />));
    const body = text($);
    expect(body).toContain('A presenter shot was not made');
    expect(body).toContain('Stopped by moderation');
    expect(body).toContain('A moderated prompt is never rewritten automatically.');
    expect($('button:contains("Try this shot again")')).toHaveLength(1);
    expect($('button:contains("Use the name card instead")')).toHaveLength(1);
    expect(body).toContain('Outcome unknown');
    expect(body).toMatch(/reserved up to\s*\$0\.40/);
    expect($('a[href="/app/presenters/pres_aaaaaaaaaaaaaaaa?generation=pgen_cccccccccccccccc#unknown"]')).toHaveLength(1);
    // A viewer sees the same facts, without the choices.
    const viewer = load(html(<PresenterClips ctx={ctx} campaignId="cmp_aaaaaaaaaaaaaaaa" attemptNo={2} renderStatus="blocked" revision={REVISION} revisionApproved clips={clips} canEdit={false} />));
    expect(viewer('button')).toHaveLength(0);
    // When trying again would be refused (attempts used up), it says so before anything is confirmed.
    const used = 'Scene s1 was tried 2 times without a usable clip. Change its line or direction (or raise the limit in settings) before paying for another attempt.';
    const refused = load(
      html(
        <PresenterClips
          ctx={ctx}
          campaignId="cmp_aaaaaaaaaaaaaaaa"
          attemptNo={2}
          renderStatus="blocked"
          revision={REVISION}
          revisionApproved
          retry={{ shots: 2, reused: 1, newClips: [], newClipsMinor: 0, providerLabel: 'Grok (xAI)', simulated: false, problem: used }}
          clips={clips}
          canEdit
        />,
      ),
    );
    expect(text(refused)).toContain(used);
    expect(refused('button:contains("Try this shot again")').attr('disabled')).toBeDefined();
    expect(refused('button:contains("Use the name card instead")').attr('disabled')).toBeUndefined();
  });

  it('the continuity item puts each clip’s stills beside the keyframe it started from, then the references', () => {
    const ref = (n: string) => ({ assetId: `ast_${n.padEnd(16, 'a')}`, sha256: 'b'.repeat(64) });
    const look = {
      references: [{ ...ref('front'), role: 'front' }, { ...ref('side'), role: 'side' }],
      keyframes: { close_up: ref('closeup'), medium: ref('medium') },
    } as unknown as IdentityHandle;
    const clips: RenderPresenterClip[] = [
      { sceneId: 's1', clipKey: 'k1', reused: false, generation: generation({}) },
      { sceneId: 's3', clipKey: 'k3', reused: false, generation: generation({ id: 'pgen_dddddddddddddddd', sceneId: 's3', stillAssetIds: ['ast_still4aaaaaaaaa', 'ast_still5aaaaaaaaa', 'ast_still6aaaaaaaaa'] }) },
    ];
    const ids = [ref('front').assetId, ref('side').assetId, ref('closeup').assetId, ref('medium').assetId, ...clips.flatMap((c) => c.generation!.stillAssetIds)];
    const $ = load(
      html(
        <ContinuityEvidence
          item={{ key: 'presenter_continuity', label: 'Face', status: 'pending', automated: false, evidence: { assetIds: ids } }}
          clips={clips}
          storyboard={REVISION.storyboard}
          look={look}
          canOpen
        />,
      ),
    );
    const rows = $('ul').toArray().map((ul) => $(ul).find('img').toArray().map((img) => $(img).attr('alt')));
    expect(rows[0]).toEqual(['Scene 1: approved keyframe', 'Scene 1: clip still at 10 %', 'Scene 1: clip still at 50 %', 'Scene 1: clip still at 90 %']);
    expect(rows[1]).toEqual(['Scene 3: approved keyframe', 'Scene 3: clip still at 10 %', 'Scene 3: clip still at 50 %', 'Scene 3: clip still at 90 %']);
    expect(rows[2]).toEqual(['Front reference', 'Side reference']);
    expect($('img[alt="Scene 3: approved keyframe"]').attr('src')).toBe(`/api/media/${ref('medium').assetId}`);
  });
});
