/**
 * The realistic look of a character revision and the rules for presenter shots (presenter-video
 * design §5.2, §6.2, §8). Pure: no database, no network.
 *
 * - `presenter_versions.renderingSettings.presenterVideo` holds the finalized identity handle.
 *   It is part of the revision's approval hash, so an approval binds to the exact identity.
 * - `presenter_versions.renderingSettings.presenterVideoDraft` holds the look wizard's state
 *   while the revision is a draft (provider, style line, voice, the chosen front still, a
 *   trained Soul ID). Generated stills live in `presenter_generations` and private assets.
 * - A presenter shot carries only the hook (first scene) or the call to action (last scene),
 *   at most two per video, 2–8 s each, never a price and never a claim: product truth stays on
 *   page and offer scenes.
 */
import { z } from 'zod';
import type { PresenterShotDirection, StoryboardScene } from '@/db/types';
import { contentHash } from '@/lib/hash';
import {
  ACTIONS,
  CAMERAS,
  FRAMINGS,
  PRESENTER_SHOT_LIMITS,
  PRESENTER_VIDEO_PROVIDER_IDS,
  SPEECH_MODES,
  assetRefSchema,
  checkPresenterText,
  identityHandleSchema,
  soulReferenceSchema,
  voiceSchema,
  type Framing,
  type IdentityHandle,
} from '@/server/providers/presenter-video';
import { sceneStatesPrice } from './types';

export const LOOK_KEY = 'presenterVideo';
export const LOOK_DRAFT_KEY = 'presenterVideoDraft';

/** What a talking presenter shot leaves after its words: a short beat before the cut. */
export const SPEECH_TAIL_MS = 400;

/* ───────────── the look ───────────── */

/** The finalized identity of a character revision, or null (none, or not a valid handle). */
export function lookOf(version: { renderingSettings: Record<string, unknown> | null | undefined }): IdentityHandle | null {
  const raw = version.renderingSettings?.[LOOK_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = identityHandleSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const lookDraftSchema = z.object({
  v: z.literal(1),
  provider: z.enum(PRESENTER_VIDEO_PROVIDER_IDS),
  styleLine: z.string().trim().min(1).max(300),
  voice: voiceSchema,
  /** The front still the owner picked from the candidates. */
  front: assetRefSchema.nullable(),
  /** A trained Higgsfield Soul ID (or the simulator's stand-in) for keyframes. */
  soul: soulReferenceSchema.nullable(),
  /** Higgsfield only: one fixed seed per revision for Soul 2 and Wan 2.6. */
  seed: z.number().int().min(1).max(1_000_000).nullable(),
  voiceSample: z
    .object({ assetId: z.string().min(1).max(100), sha256: z.string().regex(/^[0-9a-f]{64}$/), durationMs: z.number().int().min(0), generationId: z.string().min(1).max(100) })
    .nullable(),
  /**
   * The appearance, style line and allowed names that passed the likeness check on a real model
   * (live looks only), by hash. A paid step of a live look checks them again when they changed.
   */
  likeness: z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).nullable().optional(),
});
export type LookDraft = z.infer<typeof lookDraftSchema>;

/** The look wizard's state on a draft revision, or null. */
export function lookDraftOf(version: { renderingSettings: Record<string, unknown> | null | undefined }): LookDraft | null {
  const raw = version.renderingSettings?.[LOOK_DRAFT_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = lookDraftSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** True when two revisions show the same face (references, keyframes, identity, provider, models). */
export function sameFace(a: IdentityHandle | null, b: IdentityHandle | null): boolean {
  if (!a || !b) return a === b;
  const face = (h: IdentityHandle) =>
    contentHash({ provider: h.provider, models: h.models, identity: h.identity, references: h.references.map((r) => [r.role, r.sha256]), keyframes: h.keyframes, seed: h.seed ?? null, appearance: h.appearance, styleLine: h.styleLine });
  return face(a) === face(b);
}

/** True when two revisions speak with the same voice. */
export function sameLookVoice(a: IdentityHandle | null, b: IdentityHandle | null): boolean {
  return contentHash(a?.voice ?? null) === contentHash(b?.voice ?? null);
}

/** Higgsfield's fixed seed for a revision: stable, 1–1,000,000. */
export function lookSeed(versionId: string): number {
  return 1 + (parseInt(contentHash({ seed: versionId }).slice(0, 8), 16) % 1_000_000);
}

/* ───────────── presenter shots ───────────── */

export type ShotBeat = 'hook' | 'cta';

/** The hook is the first scene, the call to action the last one. Nothing else is a beat. */
export function beatOf(index: number, count: number): ShotBeat | null {
  if (index === 0) return 'hook';
  if (count > 1 && index === count - 1) return 'cta';
  return null;
}

const directionSchema = z.object({
  framing: z.enum(FRAMINGS),
  camera: z.enum(CAMERAS),
  action: z.enum(ACTIONS),
  speech: z.enum(SPEECH_MODES),
});
export { directionSchema as presenterDirectionSchema };

/** The default direction of a beat: a close-up hook that pushes in, a medium call to action. */
export function defaultDirection(beat: ShotBeat, speaks: boolean): PresenterShotDirection {
  return beat === 'hook'
    ? { framing: 'close_up', camera: 'slow_push_in', action: 'talks_to_camera', speech: speaks ? 'lip_sync' : 'silent' }
    : { framing: 'medium', camera: 'static', action: 'gestures_down', speech: speaks ? 'lip_sync' : 'silent' };
}

/** A framing the look has an approved keyframe for, preferring the one asked for. */
function availableFraming(look: IdentityHandle, wanted: Framing, beat: ShotBeat): Framing | null {
  if (look.keyframes[wanted]) return wanted;
  const order: Framing[] = beat === 'hook' ? ['close_up', 'medium', 'medium_wide'] : ['medium', 'close_up', 'medium_wide'];
  return order.find((f) => look.keyframes[f]) ?? null;
}

/** Can the look speak a lip-synced line? (A voice, and for Higgsfield the scene's voice line.) */
export function lookSpeaks(look: IdentityHandle): boolean {
  return look.voice.kind === 'preset';
}

export type VoiceNeed = 'none' | 'clip' | 'voice_over';

/**
 * Whether a scene needs the approved line spoken in the presenter's voice at draft time:
 * - `clip`: a Higgsfield talking shot, driven by our WAV of the line (Wan 2.6);
 * - `voice_over`: any other scene with a line, narrated in the same voice;
 * - `none`: no voice, no line, a silent shot, or a shot whose provider speaks the line itself (xAI, the simulator).
 */
export function voiceNeedOf(scene: Pick<StoryboardScene, 'line' | 'visual'>, look: IdentityHandle | null): VoiceNeed {
  if (!look || look.voice.kind !== 'preset' || !scene.line.trim()) return 'none';
  if (scene.visual.kind === 'presenter_shot') {
    if (scene.visual.presenter?.speech !== 'lip_sync') return 'none';
    return look.provider === 'higgsfield' ? 'clip' : 'none';
  }
  return 'voice_over';
}

export interface ShotProblem {
  sceneId: string;
  message: string;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`;

/**
 * Why a storyboard's presenter shots cannot be approved or rendered, in plain sentences. Empty
 * when it has none or all follow the rules.
 */
export function presenterShotProblems(storyboard: readonly StoryboardScene[], look: IdentityHandle | null, opts: { allowedNames?: readonly string[] } = {}): ShotProblem[] {
  const problems: ShotProblem[] = [];
  const shots = storyboard.map((scene, index) => ({ scene, index })).filter(({ scene }) => scene.visual.kind === 'presenter_shot');
  if (shots.length === 0) return problems;
  if (shots.length > PRESENTER_SHOT_LIMITS.maxPerVideo) {
    problems.push({ sceneId: shots[PRESENTER_SHOT_LIMITS.maxPerVideo]!.scene.id, message: `A video has at most ${PRESENTER_SHOT_LIMITS.maxPerVideo} presenter shots; this one has ${shots.length}.` });
  }
  for (const { scene, index } of shots) {
    const label = `Scene ${scene.id}`;
    if (!look) {
      problems.push({ sceneId: scene.id, message: `${label} is a presenter shot, and the presenter has no approved realistic look. Make the look, or turn the shot into a captions-only presenter card.` });
      continue;
    }
    if (!beatOf(index, storyboard.length)) {
      problems.push({ sceneId: scene.id, message: `${label}: presenter shots carry only the hook (the first scene) or the call to action (the last scene).` });
    }
    const duration = scene.endMs - scene.startMs;
    if (duration < PRESENTER_SHOT_LIMITS.minMs || duration > PRESENTER_SHOT_LIMITS.maxMs) {
      problems.push({ sceneId: scene.id, message: `${label} lasts ${seconds(duration)}; a presenter shot lasts 2 to 8 seconds.` });
    }
    if (scene.showsPrice || sceneStatesPrice(scene)) {
      problems.push({ sceneId: scene.id, message: `${label}: a presenter shot never states the price. The offer card shows it.` });
    }
    if (scene.claimIds.length > 0) {
      problems.push({ sceneId: scene.id, message: `${label}: product facts stay on page and offer scenes, so a presenter shot relies on no claim.` });
    }
    if (!scene.line.trim()) problems.push({ sceneId: scene.id, message: `${label}: a presenter shot needs its line; the captions carry it.` });
    const direction = directionSchema.safeParse(scene.visual.presenter);
    if (!direction.success) {
      problems.push({ sceneId: scene.id, message: `${label}: the shot has no valid framing, camera, action and speech.` });
      continue;
    }
    const d = direction.data;
    if (!look.keyframes[d.framing]) problems.push({ sceneId: scene.id, message: `${label}: the look has no approved ${d.framing.replace('_', ' ')} keyframe.` });
    if (d.speech === 'lip_sync' && look.voice.kind !== 'preset') {
      problems.push({ sceneId: scene.id, message: `${label}: this presenter has no voice, so the shot must be silent (the captions carry the words).` });
    }
    if (d.speech === 'lip_sync' && look.provider === 'higgsfield' && !scene.voiceLine) {
      problems.push({ sceneId: scene.id, message: `${label}: a Higgsfield talking shot follows the approved voice line, and this scene has none. Make it silent, or add an xAI key for speech.` });
    }
    for (const finding of checkPresenterText('line', scene.line, { allowedNames: opts.allowedNames })) {
      problems.push({ sceneId: scene.id, message: `${label}: ${finding.reason}` });
    }
  }
  return problems;
}

/** A presenter shot turned into the captions-only presenter card (same line, same timing). */
function demote(scene: StoryboardScene): StoryboardScene {
  const { presenter: _presenter, ...rest } = scene.visual;
  return { ...scene, visual: { ...rest, kind: 'presenter_card' } };
}

/**
 * The drafting rules, applied in code to whatever the model (or an edit) proposed: a presenter
 * shot that breaks a rule becomes the captions-only presenter card, a shot's length is clamped
 * to 2–8 s, its framing is one the look has a keyframe for, and it is silent when the presenter
 * has no voice. Times are not renumbered here (the caller normalizes them).
 */
export function applyPresenterShotRules(
  storyboard: readonly StoryboardScene[],
  look: IdentityHandle | null,
  opts: { allowedNames?: readonly string[] } = {},
): { storyboard: StoryboardScene[]; notes: string[] } {
  const notes: string[] = [];
  let kept = 0;
  const out = storyboard.map((scene, index) => {
    if (scene.visual.kind !== 'presenter_shot') {
      // Only shots carry a direction.
      if (scene.visual.presenter) return demote(scene);
      return scene;
    }
    const beat = beatOf(index, storyboard.length);
    const why = !look
      ? 'the presenter has no approved realistic look'
      : !beat
        ? 'presenter shots carry only the hook and the call to action'
        : kept >= PRESENTER_SHOT_LIMITS.maxPerVideo
          ? `a video has at most ${PRESENTER_SHOT_LIMITS.maxPerVideo} presenter shots`
          : scene.showsPrice || sceneStatesPrice(scene)
            ? 'a presenter shot never states the price'
            : scene.claimIds.length > 0
              ? 'product facts stay on page and offer scenes'
              : !scene.line.trim()
                ? 'a presenter shot needs its line'
                : checkPresenterText('line', scene.line, { allowedNames: opts.allowedNames }).length > 0
                  ? 'its line names or imitates a real person, or claims experience the presenter does not have'
                  : null;
    if (why || !look || !beat) {
      notes.push(`Scene ${scene.id} became a captions-only presenter card: ${why ?? 'it is not a hook or call to action'}.`);
      return demote(scene);
    }
    const asked = directionSchema.safeParse(scene.visual.presenter);
    const base = asked.success ? asked.data : defaultDirection(beat, lookSpeaks(look));
    const framing = availableFraming(look, base.framing, beat);
    if (!framing) {
      notes.push(`Scene ${scene.id} became a captions-only presenter card: the look has no approved keyframe.`);
      return demote(scene);
    }
    const speech: PresenterShotDirection['speech'] = base.speech === 'lip_sync' && lookSpeaks(look) ? 'lip_sync' : 'silent';
    const duration = Math.min(PRESENTER_SHOT_LIMITS.maxMs, Math.max(PRESENTER_SHOT_LIMITS.minMs, Math.round(scene.endMs - scene.startMs)));
    kept++;
    return { ...scene, endMs: scene.startMs + duration, showsPrice: false, visual: { kind: 'presenter_shot' as const, presenter: { ...base, framing, speech } } };
  });
  return { storyboard: out, notes };
}

/** Contiguous scenes from 0 ms, each at least one second (the storyboard's own rule). */
export function normalizeSceneTimes<T extends { startMs: number; endMs: number }>(scenes: readonly T[]): T[] {
  let clock = 0;
  return scenes.map((s) => {
    const duration = Math.max(1000, Math.round(s.endMs - s.startMs));
    const out = { ...s, startMs: clock, endMs: clock + duration };
    clock += duration;
    return out;
  });
}

/**
 * Scene lengths once the spoken lines are known: a scene lasts at least its speech plus a short
 * beat. A presenter shot whose speech does not fit in 8 s becomes a presenter card (the voice
 * line stays, as voice-over). Times are renumbered from 0.
 */
export function fitScenesToSpeech(storyboard: readonly StoryboardScene[], speechMs: ReadonlyMap<string, number>): { storyboard: StoryboardScene[]; notes: string[] } {
  const notes: string[] = [];
  const fitted = storyboard.map((scene) => {
    const spoken = speechMs.get(scene.id);
    if (spoken === undefined) return scene;
    const needed = spoken + SPEECH_TAIL_MS;
    const duration = scene.endMs - scene.startMs;
    if (scene.visual.kind === 'presenter_shot' && needed > PRESENTER_SHOT_LIMITS.maxMs) {
      notes.push(`Scene ${scene.id} became a presenter card with voice-over: its line takes ${seconds(spoken)}, longer than a presenter shot.`);
      const card = demote(scene);
      return { ...card, endMs: card.startMs + Math.max(duration, needed) };
    }
    return needed > duration ? { ...scene, endMs: scene.startMs + needed } : scene;
  });
  return { storyboard: normalizeSceneTimes(fitted), notes };
}
