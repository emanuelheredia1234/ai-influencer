/**
 * StoryboardScene[] (the shape stored in script revisions) → VideoSpec.
 *
 * This is a pure mapping. The caller reads the image bytes and has already checked that every
 * asset is approved for public renders, that the claims are approved and that price copy is not
 * suppressed; nothing here can check that.
 */
import type { StoryboardScene } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import type { BrandColors } from '../workers/protocol';
import type { VideoImageLayer, VideoScene, VideoSpec } from './spec';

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
}

function imageFor(extras: StoryboardExtras, assetId: string): Uint8Array | undefined {
  const images = extras.images;
  if (!images) return undefined;
  if (images instanceof Map) return images.get(assetId);
  return Object.prototype.hasOwnProperty.call(images, assetId) ? (images as Record<string, Uint8Array>)[assetId] : undefined;
}

const MOTION = { in: 'zoom-in', out: 'zoom-out', none: 'none' } as const;
const PLACEHOLDER_LABEL: Record<StoryboardScene['visual']['kind'], string> = {
  sample_page: 'Sample page',
  screen_capture: 'Screen capture',
  title_card: 'Title',
  offer_card: 'Offer',
  presenter_card: 'Presenter',
};

export function specFromStoryboard(scenes: readonly StoryboardScene[], extras: StoryboardExtras): VideoSpec {
  if (scenes.length === 0) throw new ValidationError('The storyboard has no scenes.');
  const out: VideoScene[] = scenes.map((scene, i) => {
    const durationMs = Math.round(scene.endMs - scene.startMs);
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw new ValidationError(`Scene ${i + 1} of the storyboard ends before it starts (${scene.startMs} ms to ${scene.endMs} ms).`);
    }
    const visual = scene.visual;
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
        video.eyebrow = PLACEHOLDER_LABEL[visual.kind];
        video.body = scene.onScreen;
      } else {
        throw new ValidationError(
          visual.assetId
            ? `Scene ${i + 1} needs the image for asset ${visual.assetId}, and it was not provided.`
            : `Scene ${i + 1} is a ${PLACEHOLDER_LABEL[visual.kind].toLowerCase()} scene without an asset.`,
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
  return spec;
}
