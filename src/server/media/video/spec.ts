/**
 * VideoSpec: what the renderer is asked to draw. Validated here (zod) before any work starts,
 * then resolved into the plain structure the worker thread receives.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RelRect } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import { canonicalJson } from '@/lib/hash';
import { buildCues, type CaptionCue } from '../captions';
import { charactersMissingFrom, FONT_MONO, FONT_SANS } from '../fonts';
import { assertDecodableImage } from '../image';
import type { BrandColors, ResolvedBackground, ResolvedImageLayer, ResolvedScene, ResolvedSpec, SceneMotion } from '../workers/protocol';
import { ENCODE } from './ffmpeg';

export type { BrandColors, SceneMotion } from '../workers/protocol';

export const VIDEO_WIDTH = 1080;
export const VIDEO_HEIGHT = 1920;
export const VIDEO_FPS = 30;
/** Bump when the drawing or the encode changes in a way that changes the output. */
export const RENDERER_VERSION = 'canvas-pipe/2';

/** ARCHITECTURE §13 tokens, plus the paper, marker and pen colors frames need. */
export const DEFAULT_BRAND: BrandColors = {
  ink: '#1B1740',
  violet: '#4F3DB8',
  lavender: '#B8ACF6',
  mint: '#A6F0CF',
  wash: '#EFEDFB',
  mist: '#F4F5F8',
  slate: '#4B5565',
  line: '#E3E5EC',
  paper: '#FFFFFF',
  highlight: '#4F3DB8',
  pen: '#1D4ED8',
};

export const VIDEO_LIMITS = {
  maxScenes: 40,
  minSceneMs: 300,
  maxSceneMs: 60_000,
  minTotalMs: 1000,
  maxTotalMs: 180_000,
  maxImagesPerScene: 4,
  maxImages: 40,
  /** Clips outside this range are refused by at least one of TikTok, Reels and Shorts. */
  publishableMinMs: 3000,
  publishableMaxMs: 90_000,
} as const;

/** `light`, `dark` and `wash` are built from the brand colors. */
export type SceneBackground = 'light' | 'dark' | 'wash' | { color: string } | { from: string; to: string; direction?: 'vertical' | 'diagonal' };

export interface VideoImageLayer {
  /** PNG, JPEG or WebP bytes. */
  png: Uint8Array;
  /** Where the image goes, in fractions of the frame. Absent = the free area under the text. */
  placement?: RelRect;
  /** Default `contain`. */
  fit?: 'contain' | 'cover';
  /** Part of the source image to show, in fractions of the image. */
  crop?: RelRect;
  /** White rounded card with a shadow behind the image. Default true. */
  card?: boolean;
  /** Marker rectangle, in fractions of the source image (before cropping). */
  highlight?: RelRect & { label?: string };
  /** Sample handwriting; each point is the start of the baseline, in fractions of the source image. */
  handwriting?: { text: string; x: number; y: number }[];
}

export interface VideoScene {
  id?: string;
  durationMs: number;
  /** Default `light`. */
  background?: SceneBackground;
  /** Small label above the headline. */
  eyebrow?: string;
  headline?: string;
  body?: string;
  /** Short emphasized value drawn as a pill, for example a verified price. */
  badge?: string;
  /** Call-to-action label drawn as a button shape. */
  cta?: string;
  images?: VideoImageLayer[];
  /** Spoken line or caption. Goes into the caption files and, unless `burnCaption` is false, onto the frames. */
  caption?: string;
  /** Default true. */
  burnCaption?: boolean;
  /** Slow movement of the content layer. Captions and labels never move. Default `none`. */
  motion?: SceneMotion;
}

export interface VideoSpec {
  scenes: VideoScene[];
  /**
   * Drawn at the top of every frame from the first one, never faded or moved
   * (for example "Ad for Monday Map • AI presenter", REQUIREMENTS C6).
   */
  disclosure: { label: string };
  /** Name plate under the disclosure label, on every frame. */
  presenter?: { name: string; badge?: string };
  /** Overrides for single brand colors; the rest come from DEFAULT_BRAND. */
  brand?: Partial<BrandColors>;
  /** Length of the fade between scenes. Default 400 ms; 0 = hard cuts. */
  crossfadeMs?: number;
  /** Scene the thumbnail is taken from. Default 0. */
  thumbnailScene?: number;
}

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a color like #4F3DB8');
const fraction = z.number().min(0).max(1);
const relRect = z.object({ x: fraction, y: fraction, w: z.number().gt(0).max(1), h: z.number().gt(0).max(1) });
const line = (max: number) => z.string().max(max, `must be at most ${max} characters`);

const imageLayerSchema = z.object({
  png: z.instanceof(Uint8Array, { message: 'must be image bytes' }),
  placement: relRect.optional(),
  fit: z.enum(['contain', 'cover']).optional(),
  crop: relRect.optional(),
  card: z.boolean().optional(),
  highlight: relRect.extend({ label: line(60).optional() }).optional(),
  handwriting: z
    .array(z.object({ text: line(60), x: fraction, y: fraction }))
    .max(12)
    .optional(),
});

const backgroundSchema = z.union([
  z.enum(['light', 'dark', 'wash']),
  z.object({ color: hex }),
  z.object({ from: hex, to: hex, direction: z.enum(['vertical', 'diagonal']).optional() }),
]);

const sceneSchema = z.object({
  id: line(80).optional(),
  durationMs: z.number().int().min(VIDEO_LIMITS.minSceneMs).max(VIDEO_LIMITS.maxSceneMs),
  background: backgroundSchema.optional(),
  eyebrow: line(60).optional(),
  headline: line(160).optional(),
  body: line(600).optional(),
  badge: line(24).optional(),
  cta: line(60).optional(),
  images: z.array(imageLayerSchema).max(VIDEO_LIMITS.maxImagesPerScene).optional(),
  caption: line(400).optional(),
  burnCaption: z.boolean().optional(),
  motion: z.enum(['none', 'zoom-in', 'zoom-out', 'pan-up', 'pan-down']).optional(),
});

const brandSchema = z
  .object({
    ink: hex,
    violet: hex,
    lavender: hex,
    mint: hex,
    wash: hex,
    mist: hex,
    slate: hex,
    line: hex,
    paper: hex,
    highlight: hex,
    pen: hex,
  })
  .partial();

export const videoSpecSchema = z.object({
  scenes: z.array(sceneSchema).min(1, 'needs at least one scene').max(VIDEO_LIMITS.maxScenes),
  disclosure: z.object({ label: z.string().trim().min(1, 'is required: every video carries its disclosure label').max(80) }),
  presenter: z.object({ name: z.string().trim().min(1).max(60), badge: line(40).optional() }).optional(),
  brand: brandSchema.optional(),
  crossfadeMs: z.number().int().min(0).max(2000).optional(),
  thumbnailScene: z.number().int().min(0).optional(),
});

export interface ResolvedVideo {
  spec: ResolvedSpec;
  /** Distinct image files referenced by the scenes. */
  images: Uint8Array[];
  totalMs: number;
  thumbnailScene: number;
  /** Caption cues on the video's timeline. */
  cues: CaptionCue[];
  /** sha256 over everything that determines the frames and the encode. */
  inputHash: string;
  warnings: string[];
}

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

function resolveBackground(background: SceneBackground | undefined, brand: BrandColors): ResolvedBackground {
  if (background === undefined || background === 'light') return { kind: 'gradient', from: brand.paper, to: brand.wash, direction: 'vertical' };
  if (background === 'dark') return { kind: 'gradient', from: brand.ink, to: brand.violet, direction: 'diagonal' };
  if (background === 'wash') return { kind: 'solid', color: brand.wash };
  if ('color' in background) return { kind: 'solid', color: background.color };
  return { kind: 'gradient', from: background.from, to: background.to, direction: background.direction ?? 'vertical' };
}

const text = (value: string | undefined): string | undefined => {
  const trimmed = value?.replace(/\r\n?/g, '\n').trim();
  return trimmed ? trimmed : undefined;
};

function assertDrawable(value: string, family: string, field: string, what: string): void {
  const missing = charactersMissingFrom(value, family);
  if (!missing.length) return;
  const list = missing.slice(0, 12).join(' ');
  throw new ValidationError(
    `The video spec is not valid: ${field} uses ${missing.length === 1 ? 'a character' : 'characters'} the video fonts cannot draw (${list}). ${what} must appear on every frame in full, so write it in Latin letters (the bundled fonts cover Latin scripts only).`,
    { issues: [{ path: field, message: `characters the video fonts cannot draw: ${list}` }] },
  );
}

/**
 * Validate a spec and apply the defaults. Throws a ValidationError that names the field, or a
 * MediaError when an image cannot be used.
 */
export function resolveVideoSpec(input: VideoSpec): ResolvedVideo {
  const parsed = videoSpecSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'spec';
    throw new ValidationError(`The video spec is not valid: ${where} ${issue?.message ?? 'is invalid'}.`, {
      issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const spec = parsed.data;
  const totalMs = spec.scenes.reduce((sum, scene) => sum + scene.durationMs, 0);
  if (totalMs < VIDEO_LIMITS.minTotalMs || totalMs > VIDEO_LIMITS.maxTotalMs) {
    throw new ValidationError(
      `The video would be ${(totalMs / 1000).toFixed(1)} seconds long. It must be between ${VIDEO_LIMITS.minTotalMs / 1000} and ${VIDEO_LIMITS.maxTotalMs / 1000} seconds.`,
    );
  }
  const thumbnailScene = spec.thumbnailScene ?? 0;
  if (thumbnailScene >= spec.scenes.length) {
    throw new ValidationError(`The video spec is not valid: thumbnailScene is ${thumbnailScene}, but there are only ${spec.scenes.length} scenes.`);
  }

  // The disclosure and the presenter plate must be on the frame exactly as written
  // (REQUIREMENTS C6). Text elsewhere may lose a character the fonts lack, with a warning;
  // these may not, or the label could end up partly or entirely blank.
  assertDrawable(spec.disclosure.label, FONT_SANS, 'disclosure.label', 'The disclosure label');
  if (spec.presenter) {
    assertDrawable(spec.presenter.name, FONT_SANS, 'presenter.name', 'The presenter name');
    if (spec.presenter.badge) assertDrawable(spec.presenter.badge, FONT_MONO, 'presenter.badge', 'The presenter badge');
  }

  const brand: BrandColors = { ...DEFAULT_BRAND, ...Object.fromEntries(Object.entries(spec.brand ?? {}).filter(([, v]) => v !== undefined)) };
  const warnings: string[] = [];
  if (totalMs < VIDEO_LIMITS.publishableMinMs) warnings.push('The video is shorter than 3 seconds. TikTok, Reels and Shorts do not accept clips that short.');
  if (totalMs > VIDEO_LIMITS.publishableMaxMs) warnings.push('The video is longer than 90 seconds, which is over the limit for Facebook Reels.');

  // The same image used in several scenes is sent to the worker once.
  const images: Uint8Array[] = [];
  const imageHashes: string[] = [];
  const imageIndex = (bytes: Uint8Array, label: string): number => {
    assertDecodableImage(bytes, label);
    const hash = sha256(bytes);
    const known = imageHashes.indexOf(hash);
    if (known >= 0) return known;
    if (images.length >= VIDEO_LIMITS.maxImages) throw new ValidationError(`The video uses more than ${VIDEO_LIMITS.maxImages} different images.`);
    images.push(bytes);
    imageHashes.push(hash);
    return images.length - 1;
  };

  const scenes = spec.scenes.map((scene, i) => ({ ...scene, id: scene.id?.trim() || `scene-${i + 1}`, caption: text(scene.caption) }));
  const cues = buildCues(scenes.map((s) => ({ id: s.id, durationMs: s.durationMs, caption: s.caption })));

  let clock = 0;
  const resolvedScenes: ResolvedScene[] = scenes.map((scene, i) => {
    const start = clock;
    clock += scene.durationMs;
    const burnCaption = scene.burnCaption !== false && Boolean(scene.caption);
    const layers: ResolvedImageLayer[] = (scene.images ?? []).map((layer, n) => ({
      image: imageIndex(layer.png, `Image ${n + 1} of scene ${i + 1}`),
      ...(layer.placement ? { placement: layer.placement } : {}),
      fit: layer.fit ?? 'contain',
      ...(layer.crop ? { crop: layer.crop } : {}),
      card: layer.card ?? true,
      ...(layer.highlight ? { highlight: layer.highlight } : {}),
      handwriting: (layer.handwriting ?? []).filter((note) => note.text.trim()),
    }));
    const resolved: ResolvedScene = {
      id: scene.id,
      durationMs: scene.durationMs,
      background: resolveBackground(scene.background, brand),
      images: layers,
      burnCaption,
      captionCues: burnCaption
        ? cues.filter((cue) => cue.sceneId === scene.id && cue.startMs >= start && cue.startMs < clock).map((cue) => ({ startMs: cue.startMs - start, endMs: cue.endMs - start, text: cue.text }))
        : [],
      motion: scene.motion ?? 'none',
    };
    const eyebrow = text(scene.eyebrow);
    const headline = text(scene.headline);
    const body = text(scene.body);
    const badge = text(scene.badge);
    const cta = text(scene.cta);
    if (eyebrow) resolved.eyebrow = eyebrow;
    if (headline) resolved.headline = headline;
    if (body) resolved.body = body;
    if (badge) resolved.badge = badge;
    if (cta) resolved.cta = cta;
    if (scene.caption) resolved.caption = scene.caption;
    return resolved;
  });

  const resolved: ResolvedSpec = {
    width: VIDEO_WIDTH,
    height: VIDEO_HEIGHT,
    fps: VIDEO_FPS,
    crossfadeMs: spec.crossfadeMs ?? 400,
    brand,
    disclosureLabel: spec.disclosure.label,
    scenes: resolvedScenes,
  };
  if (spec.presenter) {
    const badge = text(spec.presenter.badge);
    resolved.presenter = badge ? { name: spec.presenter.name, badge } : { name: spec.presenter.name };
  }

  const inputHash = sha256(canonicalJson({ renderer: RENDERER_VERSION, encode: ENCODE, spec: resolved, images: imageHashes, thumbnailScene }));
  return { spec: resolved, images, totalMs, thumbnailScene, cues, inputHash, warnings };
}

/**
 * The cache and idempotency key of a render: equal specs give equal hashes, on any machine.
 * (The MP4 bytes themselves also depend on the FFmpeg build; see `outputSha256`.)
 */
export function videoInputHash(spec: VideoSpec): string {
  return resolveVideoSpec(spec).inputHash;
}
