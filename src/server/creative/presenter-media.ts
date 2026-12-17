/**
 * Presenter clips in the composed video (presenter-video design §8, §10): the clip files a
 * render uses, the soundtrack (lip-synced clip sound, our approved voice lines for audio-driven
 * clips, voice-over on page scenes), and the quality review items that check the clips against
 * the approved identity.
 *
 * Reads files and runs FFmpeg: never call it inside a transaction.
 */
import type { ChecklistItem, StoryboardScene } from '@/db/types';
import { errorMessage } from '@/lib/errors';
import { readAsset, type Ctx } from '@/server/core';
import {
  buildSoundtrack,
  decodeClipAudio,
  pcm16leToWav,
  probeVideo,
  readWav,
  sceneTimeline,
  wavInfo,
  type SoundtrackSegment,
  type VideoClipLayer,
  type VideoSoundtrack,
  type VideoSpec,
} from '@/server/media';
import { settingsHash, type IdentityHandle } from '@/server/providers/presenter-video';
import { listPresenterGenerations, presenterClipsOf, type PresenterGeneration } from './presenter-generations';
import { lookOf } from './presenter-look';
import type { PresenterVersion, Render, ScriptRevision } from './types';

export interface PresenterMedia {
  /** Clip files by scene id. */
  clips: Map<string, VideoClipLayer>;
  /** A still instead of a clip (the simulator without FFmpeg), by scene id. */
  stills: Map<string, Uint8Array>;
  generations: Map<string, PresenterGeneration>;
  /** True when any clip came from the simulator: the video can never be published. */
  simulated: boolean;
}

/** The clip files of a render, read from private storage. Null when the render uses none. */
export async function presenterMediaFor(ctx: Ctx, render: Pick<Render, 'settings'>): Promise<PresenterMedia | null> {
  const entries = presenterClipsOf(render);
  if (entries.length === 0) return null;
  const generations = new Map((await listPresenterGenerations(ctx, { ids: entries.map((e) => e.generationId), limit: 50 })).map((g) => [g.id, g]));
  const media: PresenterMedia = { clips: new Map(), stills: new Map(), generations, simulated: false };
  for (const entry of entries) {
    const g = generations.get(entry.generationId);
    const assetId = g?.status === 'succeeded' ? g.outputAssetIds[0] : undefined;
    if (!g || !assetId) throw new Error(`The presenter clip for scene ${entry.sceneId} is not ready.`);
    if (g.provider === 'simulator') media.simulated = true;
    const { asset, bytes } = await readAsset(ctx, assetId, { purpose: 'render' });
    const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (asset.kind === 'presenter_clip') media.clips.set(entry.sceneId, { mp4: data, sha256: asset.sha256 });
    else media.stills.set(entry.sceneId, data);
  }
  return media;
}

/**
 * The storyboard as the renderer draws it: a presenter shot whose clip is a still (the
 * simulator without FFmpeg) is drawn as a presenter card, then given the still as its picture.
 */
export function storyboardForMedia(storyboard: readonly StoryboardScene[], media: PresenterMedia | null): StoryboardScene[] {
  if (!media || media.stills.size === 0) return [...storyboard];
  return storyboard.map((scene) => {
    if (!media.stills.has(scene.id)) return scene;
    const { presenter: _presenter, ...visual } = scene.visual;
    return { ...scene, visual: { ...visual, kind: 'presenter_card' as const } };
  });
}

/** Put the simulator's stills in as full-frame pictures (no text covers them but the overlays). */
export function applyStills(spec: VideoSpec, media: PresenterMedia | null): VideoSpec {
  if (!media || media.stills.size === 0) return spec;
  return {
    ...spec,
    scenes: spec.scenes.map((scene) => {
      const still = scene.id ? media.stills.get(scene.id) : undefined;
      if (!still) return scene;
      return { id: scene.id, durationMs: scene.durationMs, caption: scene.caption, motion: scene.motion, background: 'dark' as const, images: [{ png: still, fit: 'cover' as const, card: false, placement: { x: 0, y: 0, w: 1, h: 1 } }] };
    }),
  };
}

/** Below this level (about −40 dBFS over 50 ms) a stretch of a clip's sound is silence: no word is lost when it is cut. */
const SILENCE_RMS = 0.01;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** How long the sound goes on after `fromMs`, ignoring silence (0 when only silence follows). */
function soundAfter(wav: Uint8Array, fromMs: number): number {
  const audio = readWav(wav, { label: "The presenter clip's sound" });
  const start = Math.round((fromMs * audio.sampleRate) / 1000);
  const window = Math.max(1, Math.round(audio.sampleRate * 0.05));
  let lastLoud = -1;
  for (let at = start; at < audio.frames; at += window) {
    const end = Math.min(audio.frames, at + window);
    let sum = 0;
    for (const channel of audio.channelData) for (let i = at; i < end; i++) sum += channel[i]! * channel[i]!;
    if (Math.sqrt(sum / ((end - at) * audio.channelData.length)) > SILENCE_RMS) lastLoud = end;
  }
  return lastLoud < 0 ? 0 : ((lastLoud - start) * 1000) / audio.sampleRate;
}

/** The first `maxMs` of a 16-bit PCM WAV (anything else is returned whole; the soundtrack cuts it). */
function firstOf(wav: Uint8Array, maxMs: number): Uint8Array {
  const info = wavInfo(wav);
  const frames = Math.round((maxMs * info.sampleRate) / 1000);
  if (info.encoding !== 'pcm' || info.bitsPerSample !== 16 || frames >= info.frames) return wav;
  return pcm16leToWav(wav.subarray(info.dataOffset, info.dataOffset + frames * info.channels * 2), { sampleRate: info.sampleRate, channels: info.channels });
}

/**
 * The video's sound (presenter-video design §10.3), or null when nothing is spoken: a
 * lip-synced clip's own sound (xAI, the simulator), our approved WAV for an audio-driven clip
 * (Higgsfield) with the clip's own sound left out, and voice-over lines on the other scenes.
 * Silent shots stay silent. Each segment starts with its scene and is cut at its end; a clip
 * whose presenter is still speaking when its scene ends is reported (words cut), a clip that is
 * only silent there is cut quietly.
 */
export async function soundtrackFor(ctx: Ctx, spec: VideoSpec, revision: Pick<ScriptRevision, 'storyboard'>, media: PresenterMedia | null, look: IdentityHandle | null): Promise<{ audio: VideoSoundtrack | null; warnings: string[] }> {
  const timeline = sceneTimeline(spec);
  const segments: SoundtrackSegment[] = [];
  const warnings: string[] = [];
  for (const [index, scene] of revision.storyboard.entries()) {
    const time = timeline.scenes[index];
    if (!time) continue;
    const maxMs = time.endMs - time.startMs;
    const clip = media?.clips.get(scene.id);
    if (scene.visual.kind === 'presenter_shot' && clip) {
      if (scene.visual.presenter?.speech !== 'lip_sync') continue;
      if (look?.provider === 'higgsfield') {
        if (scene.voiceLine) segments.push({ startMs: time.startMs, maxMs, wav: await voiceLineBytes(ctx, scene.voiceLine.assetId), label: `scene ${scene.id}` });
        continue;
      }
      try {
        // The clip's whole sound: what runs past the end of the scene is measured, then cut here.
        const wav = await decodeClipAudio(clip.mp4);
        if (wav) {
          const spokenAfter = soundAfter(wav, maxMs);
          if (spokenAfter > 0) {
            warnings.push(
              `The presenter in scene ${scene.id} still speaks when the scene ends at ${seconds(maxMs)}: about ${seconds(spokenAfter)} of speech past the end was cut. Lengthen the scene or shorten its line, then render again.`,
            );
          }
          segments.push({ startMs: time.startMs, maxMs, wav: firstOf(wav, maxMs), label: `scene ${scene.id}` });
        } else {
          warnings.push(`The presenter clip of scene ${scene.id} has no sound.`);
        }
      } catch (error) {
        warnings.push(`The sound of the presenter clip of scene ${scene.id} could not be read: ${errorMessage(error)}`);
      }
      continue;
    }
    if (scene.voiceLine) segments.push({ startMs: time.startMs, maxMs, wav: await voiceLineBytes(ctx, scene.voiceLine.assetId), label: `scene ${scene.id}` });
  }
  if (segments.length === 0) return { audio: null, warnings };
  const built = buildSoundtrack({ totalMs: timeline.totalMs, segments });
  return { audio: { wav: built.wav, sha256: built.sha256 }, warnings: [...warnings, ...built.warnings] };
}

async function voiceLineBytes(ctx: Ctx, assetId: string): Promise<Uint8Array> {
  const { bytes } = await readAsset(ctx, assetId, { purpose: 'render' });
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/* ───────────── quality review ───────────── */

export const PRESENTER_HUMAN_ITEMS: readonly { key: string; label: string }[] = [
  { key: 'presenter_continuity', label: 'Face, hair, clothes and voice match the approved character references' },
  { key: 'presenter_speech_matches_line', label: 'Play with sound: the presenter says exactly the approved line' },
];

const SETTINGS_LABEL = 'Presenter clips were made with the approved identity settings';

function expectedModel(look: IdentityHandle, speech: string | undefined): string {
  if (look.provider === 'higgsfield' && speech !== 'lip_sync') return look.models.videoSilent ?? look.models.video;
  return look.models.video;
}

/**
 * The presenter items of a render's quality review: the automated settings check (every clip's
 * settings hash is the approved identity's, the model is the pinned one, the clip covers its
 * scene at 720×1280, a talking clip has sound) and the human continuity check, which carries the
 * approved reference thumbnails beside each clip's stills. Earlier answers to human items stay.
 */
export async function presenterQualityItems(
  ctx: Ctx,
  render: Pick<Render, 'settings'>,
  revision: Pick<ScriptRevision, 'storyboard'>,
  version: PresenterVersion | null,
  previous: readonly ChecklistItem[],
): Promise<{ automated: ChecklistItem[]; human: ChecklistItem[] }> {
  const entries = presenterClipsOf(render);
  if (entries.length === 0) return { automated: [], human: [] };
  const look = version ? lookOf(version) : null;
  const generations = new Map((await listPresenterGenerations(ctx, { ids: entries.map((e) => e.generationId), limit: 50 })).map((g) => [g.id, g]));
  const problems: string[] = [];
  const expectedHash = look ? settingsHash(look) : null;
  if (!look || !expectedHash) problems.push('The character revision has no approved realistic look.');
  const evidence: string[] = [];
  const withoutStills: string[] = [];
  let talks = false;
  for (const entry of entries) {
    const scene = revision.storyboard.find((s) => s.id === entry.sceneId);
    const g = generations.get(entry.generationId);
    const label = `Scene ${entry.sceneId}`;
    if (!scene || scene.visual.kind !== 'presenter_shot') {
      problems.push(`${label} is no longer a presenter shot.`);
      continue;
    }
    if (!g || g.status !== 'succeeded' || !g.outputAssetIds[0]) {
      problems.push(`${label} has no finished clip.`);
      continue;
    }
    const speech = scene.visual.presenter?.speech;
    if (speech === 'lip_sync') talks = true;
    if (expectedHash && (g.settingsHash !== expectedHash || entry.settingsHash !== expectedHash)) problems.push(`${label}: the clip was made with other identity settings than the approved look.`);
    const model = typeof g.providerMeta.model === 'string' ? g.providerMeta.model : null;
    if (look && model && model !== expectedModel(look, speech)) problems.push(`${label}: the clip was made with ${model}, not the pinned ${expectedModel(look, speech)}.`);
    try {
      const { asset, bytes } = await readAsset(ctx, g.outputAssetIds[0], { purpose: 'quality_check' });
      const sceneMs = scene.endMs - scene.startMs;
      if (asset.kind !== 'presenter_clip') {
        problems.push(`${label}: the clip is a still picture (simulated without FFmpeg), not a video.`);
      } else {
        const probe = probeVideo(bytes);
        const w = probe.video?.width ?? 0;
        const h = probe.video?.height ?? 0;
        if (probe.durationMs + 50 < sceneMs) problems.push(`${label}: the clip is ${(probe.durationMs / 1000).toFixed(1)} s, shorter than the scene (${(sceneMs / 1000).toFixed(1)} s).`);
        if (h < 1270 || w < 710 || Math.abs(w / h - 9 / 16) > 0.02) problems.push(`${label}: the clip is ${w}×${h}; a 720p vertical clip is 720×1280.`);
        if (speech === 'lip_sync' && look && look.provider !== 'higgsfield' && !probe.audio) problems.push(`${label}: a talking clip without sound.`);
      }
    } catch (error) {
      problems.push(`${label}: the clip could not be read (${errorMessage(error)}).`);
    }
    evidence.push(...g.stillAssetIds);
    if (g.stillAssetIds.length === 0) withoutStills.push(entry.sceneId);
  }
  const references = look ? [...look.references.map((r) => r.assetId), ...Object.values(look.keyframes).map((k) => k!.assetId)] : [];
  const automated: ChecklistItem[] = [
    {
      key: 'presenter_settings_match',
      label: SETTINGS_LABEL,
      status: problems.length ? 'fail' : 'pass',
      automated: true,
      note: problems.length ? problems.join(' ') : `${entries.length} ${entries.length === 1 ? 'clip' : 'clips'} made with the approved settings (${expectedHash!.slice(0, 12)}).`,
    },
  ];
  const keep = (key: string): ChecklistItem | undefined => previous.find((c) => c.key === key && !c.automated);
  const human: ChecklistItem[] = PRESENTER_HUMAN_ITEMS.filter((item) => item.key !== 'presenter_speech_matches_line' || talks).map((item) => {
    const before = keep(item.key);
    const base: ChecklistItem = before ?? {
      key: item.key,
      label: item.label,
      status: 'pending',
      automated: false,
      // Stills are made with FFmpeg when a clip is collected; without them, compare the clip itself.
      ...(item.key === 'presenter_continuity' && withoutStills.length
        ? { note: `No stills for scene ${withoutStills.join(', ')} (FFmpeg was not available when the clip came in): play the clip beside the references.` }
        : {}),
    };
    return item.key === 'presenter_continuity' ? { ...base, evidence: { assetIds: [...new Set([...references, ...evidence])] } } : base;
  });
  return { automated, human };
}
