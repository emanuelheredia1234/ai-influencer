/**
 * StoryboardScene[] (the shape stored in script revisions) → VideoSpec.
 *
 * This is a pure mapping. The caller reads the image bytes and the presenter clips and has
 * already checked that every asset is approved for public renders, that the claims are approved
 * and that price copy is not suppressed; nothing here can check that.
 */
import type { StoryboardScene } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import type { BrandColors } from '../workers/protocol';
import type { VideoClipLayer, VideoImageLayer, VideoScene, VideoSoundtrack, VideoSpec } from './spec';

export interface StoryboardExtras {
  /** On-screen disclosure for every frame, for example "Ad for Monday Map • AI presenter". */
  disclosureLabel: string;
  productName?: string;
  presenter?: { name: string; badge?: string };
  brand?: Partial<BrandColors>;
  /**
   * Image bytes (PNG, JPEG or WebP) by `visual.assetId`. For a `sample_page` scene this is the
   * rendered page image; `visual.crop` then selects the part to show.
   */
  images?: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array>>;
  /**
   * What to do when a scene names an asset that is not in `images`:
   * `error` (default) refuses, so a render never silently drops the sample;
   * `placeholder` draws the scene's description instead, for previews made before assets exist.
   */
  missingImages?: 'error' | 'placeholder';
  offer?: {
    /** Shown as a badge on `offer_card` scenes, and only when the scene has `showsPrice`. */
    priceLabel?: string;
    /** Button label on `offer_card` scenes, for example "Preview Monday Map". */
    ctaLabel?: string;
    /** Short text under the product name on `offer_card` scenes, for example where the link is. */
    note?: string;
  };
  crossfadeMs?: number;
  /**
   * Presenter clips by scene id. A presenter scene (`presenter_card`, or a `presenter_shot`)
   * with a clip becomes a presenter shot: the clip fills the frame under the disclosure label,
   * the name plate and the scene's line as a caption. A clip for any other kind of scene is
   * refused: sample pages, offers and titles carry the product's facts and are never covered by
   * a face. A `presenter_shot` without its clip follows `missingImages`.
   */
  clips?: ReadonlyMap<string, VideoClipLayer> | Readonly<Record<string, VideoClipLayer>>;
  /** The video's sound (see `buildSoundtrack` and `sceneTimeline`). Absent: silence. */
  audio?: VideoSoundtrack;
}

function lookup<T>(source: ReadonlyMap<string, T> | Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return Object.prototype.hasOwnProperty.call(source, key) ? (source as Record<string, T>)[key] : undefined;
}

function keysOf(source: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>> | undefined): string[] {
  if (!source) return [];
  return source instanceof Map ? [...source.keys()] : Object.keys(source);
}

const imageFor = (extras: StoryboardExtras, assetId: string): Uint8Array | undefined => lookup(extras.images, assetId);

const MOTION = { in: 'zoom-in', out: 'zoom-out', none: 'none' } as const;
/** Kept open to kinds added later (a presenter shot), which then read as "Scene". */
const PLACEHOLDER_LABEL: Readonly<Record<string, string>> = {
  sample_page: 'Sample page',
  screen_capture: 'Screen capture',
  title_card: 'Title',
  offer_card: 'Offer',
  presenter_card: 'Presenter',
  presenter_shot: 'Presenter shot',
};
const kindLabel = (kind: string): string => PLACEHOLDER_LABEL[kind] ?? 'Scene';
/** Scenes that may show a presenter clip. */
const PRESENTER_KINDS: ReadonlySet<string> = new Set(['presenter_card', 'presenter_shot']);

export function specFromStoryboard(scenes: readonly StoryboardScene[], extras: StoryboardExtras): VideoSpec {
  if (scenes.length === 0) throw new ValidationError('The storyboard has no scenes.');
  const sceneIds = new Set(scenes.map((scene) => scene.id));
  const stray = keysOf(extras.clips).find((id) => !sceneIds.has(id));
  if (stray !== undefined) throw new ValidationError(`A presenter clip was given for scene ${stray}, which is not in the storyboard.`);
  const out: VideoScene[] = scenes.map((scene, i) => {
    const durationMs = Math.round(scene.endMs - scene.startMs);
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new ValidationError(`Scene ${i + 1} of the storyboard ends before it starts (${scene.startMs} ms to ${scene.endMs} ms).`);
    }
    const visual = scene.visual;
    const kind: string = visual.kind;
    const clip = lookup(extras.clips, scene.id);
    if (clip && !PRESENTER_KINDS.has(kind)) {
      throw new ValidationError(
        `Scene ${i + 1} (${kindLabel(kind).toLowerCase()}) cannot show a presenter clip. Clips go on presenter scenes only: product pages, offers and titles are never covered by a face.`,
      );
    }
    const video: VideoScene = {
      id: scene.id,
      durationMs,
      caption: scene.line,
      motion: MOTION[visual.zoom ?? 'none'],
    };

    if (visual.kind === 'sample_page' || visual.kind === 'screen_capture') {
      video.background = 'light';
      const bytes = visual.assetId ? imageFor(extras, visual.assetId) : undefined;
      if (bytes) {
        const layer: VideoImageLayer = { png: bytes, card: true };
        if (visual.crop) layer.crop = visual.crop;
        if (visual.highlight) layer.highlight = visual.highlight;
        if (visual.handwriting?.length) layer.handwriting = visual.handwriting;
        video.images = [layer];
      } else if (extras.missingImages === 'placeholder') {
        video.background = 'wash';
        video.eyebrow = kindLabel(kind);
        video.body = scene.onScreen;
      } else {
        throw new ValidationError(
          visual.assetId
            ? `Scene ${i + 1} needs the image for asset ${visual.assetId}, and it was not provided.`
            : `Scene ${i + 1} is a ${kindLabel(kind).toLowerCase()} scene without an asset.`,
        );
      }
    } else if (visual.kind === 'title_card') {
      video.background = 'dark';
      video.headline = extras.productName ?? scene.line;
      // The line is already on screen as the headline; do not print it twice.
      if (!extras.productName) video.burnCaption = false;
    } else if (visual.kind === 'offer_card') {
      video.background = 'dark';
      if (extras.productName) video.headline = extras.productName;
      if (extras.offer?.note) video.body = extras.offer.note;
      if (scene.showsPrice && extras.offer?.priceLabel) video.badge = extras.offer.priceLabel;
      if (extras.offer?.ctaLabel) video.cta = extras.offer.ctaLabel;
    } else if (clip) {
      // A presenter shot: the clip is the whole picture; the line is its caption.
      video.video = clip;
    } else if (kind === 'presenter_shot' && extras.missingImages !== 'placeholder') {
      throw new ValidationError(`Scene ${i + 1} is a presenter shot, and its clip was not provided.`);
    } else {
      video.background = 'wash';
      video.eyebrow = extras.presenter?.badge ?? 'AI presenter';
      video.headline = extras.presenter?.name ?? extras.productName ?? '';
    }
    return video;
  });

  const spec: VideoSpec = { scenes: out, disclosure: { label: extras.disclosureLabel } };
  if (extras.presenter) spec.presenter = extras.presenter;
  if (extras.brand) spec.brand = extras.brand;
  if (extras.crossfadeMs !== undefined) spec.crossfadeMs = extras.crossfadeMs;
  if (extras.audio) spec.audio = extras.audio;
  return spec;
}
