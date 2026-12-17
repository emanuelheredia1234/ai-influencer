/**
 * Frame drawing for the video renderer (runs inside the video worker thread).
 *
 * A frame is built from three things, so motion never moves the text people must be able to
 * read:
 *   1. the scene's content layer (background, headline, body, image cards), drawn once per
 *      scene into its own canvas and then placed on each frame with a slow zoom or pan. On a
 *      presenter scene the content layer is the clip's current frame (decoded by the worker,
 *      handed over with `setClipFrame`) and nothing else;
 *   2. the scene's caption box, drawn straight onto each frame, timed like the caption files.
 *      A presenter scene's caption is on every one of its frames, unfaded, over the picture;
 *   3. the disclosure label and the presenter name plate, drawn last on every frame, from
 *      the first frame to the last. They never fade and never move. While a presenter clip is
 *      on screen the plate's badge reads "FICTIONAL AI HOST".
 *
 * Canvas rules that matter here:
 * - each font face is registered with an alias and an explicit weight (checked once per thread);
 * - only those aliases are used, and `lang` is set, so no host font is ever involved;
 * - text is checked against the font's character map before it is drawn (see ./glyphs).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, GlobalFonts, ImageData, type Canvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import type { RelRect } from '@/db/types';
import { cleanForFont, readFontCoverage } from './glyphs';
import type { BrandColors, FontFace, ResolvedBackground, ResolvedImageLayer, ResolvedScene, ResolvedSpec } from './protocol';
import { crossfadeFrameCount, framePlan as planFrame, middleFrame, sceneTimings, type FrameStep, type SceneTiming } from './timeline';

/**
 * Margins kept clear of platform controls on TikTok, Reels and Shorts. A conservative reading
 * of the published guides; the platforms change them, so treat these as settings.
 */
export const SAFE = { top: 200, bottom: 400, left: 64, right: 136 } as const;

const SANS = 'Studio Sans';
const DISPLAY = 'Studio Display';
const MONO = 'Studio Mono';
const HAND = 'Studio Hand';

/** How far a scene zooms or pans over its length, as a fraction of the frame. */
const MOTION_AMOUNT = 0.07;

type Ctx = SKRSContext2D;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/* ───────────── fonts ───────────── */

let registeredFor: string | null = null;
const coverage = new Map<string, Set<number>>();

/**
 * Make the bundled faces available and read each family's character coverage. Runs once per
 * thread. The canvas font registry itself is shared by every thread of the process (a face
 * registered in one worker is visible in the next), so a face that is already there is not
 * registered again.
 */
export function registerFonts(fontsDir: string, faces: readonly FontFace[]): void {
  if (registeredFor === fontsDir) return;
  const known = new Map(GlobalFonts.families.map((entry) => [entry.family, new Set(entry.styles.map((style) => Number(style.weight)))]));
  for (const face of faces) {
    const file = join(fontsDir, face.file);
    if (!existsSync(file)) throw new Error(`Font file is missing: ${file}`);
    if (!known.get(face.alias)?.has(face.weight)) {
      // Alias and weight are both required: without a weight the face registered last wins.
      if (!GlobalFonts.registerFromPath(file, face.alias, { weight: face.weight, style: 'normal' })) {
        throw new Error(`Font file could not be registered: ${file}`);
      }
    }
    if (!coverage.has(face.alias)) coverage.set(face.alias, readFontCoverage(file));
  }
  registeredFor = fontsDir;
}

const font = (px: number, weight: number, family: string): string => `${weight} ${px}px "${family}"`;

/* ───────────── colors ───────────── */

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = rgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

function isDark(hex: string): boolean {
  const [r, g, b] = rgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
}

function backgroundIsDark(background: ResolvedBackground): boolean {
  if (background.kind === 'solid') return isDark(background.color);
  const [r1, g1, b1] = rgb(background.from);
  const [r2, g2, b2] = rgb(background.to);
  return (0.2126 * (r1 + r2) + 0.7152 * (g1 + g2) + 0.0722 * (b1 + b2)) / 510 < 0.5;
}

/* ───────────── text ───────────── */

/** Word wrap with measureText. Honors "\n", splits words wider than the box. */
function wrapText(g: Ctx, text: string, maxWidth: number, maxLines = Infinity): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      while (g.measureText(word).width > maxWidth && word.length > 1) {
        const lead = line ? `${line} ` : '';
        let cut = word.length - 1;
        while (cut > 1 && g.measureText(`${lead}${word.slice(0, cut)}-`).width > maxWidth) cut--;
        lines.push(`${lead}${word.slice(0, cut)}-`);
        line = '';
        word = word.slice(cut);
      }
      const candidate = line ? `${line} ${word}` : word;
      if (g.measureText(candidate).width <= maxWidth) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1] ?? '';
  while (last.length > 1 && g.measureText(`${last}...`).width > maxWidth) last = last.slice(0, -1).trimEnd();
  kept[maxLines - 1] = `${last}...`;
  return kept;
}

interface Fit {
  px: number;
  lines: string[];
  lineHeight: number;
}

/** Shrink the font until the text fits in `maxLines`; at the smallest size the rest is cut with "...". */
function fitText(
  g: Ctx,
  text: string,
  o: { maxWidth: number; maxLines: number; maxPx: number; minPx: number; weight: number; family: string; lineHeight: number },
): Fit {
  for (let px = o.maxPx; px >= o.minPx; px -= 2) {
    g.font = font(px, o.weight, o.family);
    const lines = wrapText(g, text, o.maxWidth);
    if (lines.length <= o.maxLines) return { px, lines, lineHeight: Math.round(px * o.lineHeight) };
  }
  g.font = font(o.minPx, o.weight, o.family);
  return { px: o.minPx, lines: wrapText(g, text, o.maxWidth, o.maxLines), lineHeight: Math.round(o.minPx * o.lineHeight) };
}

/** Largest font size in [minPx, maxPx] at which every given line fits the width. */
function fitLines(g: Ctx, lines: string[], maxWidth: number, maxPx: number, minPx: number, weight: number, family: string): number {
  for (let px = maxPx; px > minPx; px -= 2) {
    g.font = font(px, weight, family);
    if (lines.every((line) => g.measureText(line).width <= maxWidth)) return px;
  }
  return minPx;
}

function ellipsize(g: Ctx, text: string, maxWidth: number): string {
  if (g.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && g.measureText(`${out}...`).width > maxWidth) out = out.slice(0, -1).trimEnd();
  return `${out}...`;
}

/** The disclosure label may not be cut short (REQUIREMENTS C6); thrown when it cannot be drawn in full. */
export class DisclosureFitError extends Error {}

const DISCLOSURE = { maxPx: 34, minPx: 24, maxLines: 3, lineHeight: 1.25 } as const;

/**
 * Largest size at which the whole disclosure label fits: one line if possible, else wrapped
 * onto up to three. Never ellipsized. The schema's 80 characters always fit in three lines at
 * the smallest size; anything that does not is refused rather than drawn incomplete.
 */
function fitDisclosure(g: Ctx, label: string, maxWidth: number): Fit {
  for (let maxLines = 1; maxLines <= DISCLOSURE.maxLines; maxLines++) {
    for (let px = DISCLOSURE.maxPx; px >= DISCLOSURE.minPx; px -= 2) {
      g.font = font(px, 700, SANS);
      const lines = wrapText(g, label, maxWidth).filter((line) => line.length > 0);
      if (lines.length <= maxLines) return { px, lines, lineHeight: Math.round(px * DISCLOSURE.lineHeight) };
    }
  }
  throw new DisclosureFitError('The disclosure label is too long to be shown in full on the video. Shorten it.');
}

/* ───────────── stage ───────────── */

interface CaptionLayout {
  startMs: number;
  endMs: number;
  px: number;
  lineHeight: number;
  lines: string[];
  box: Rect;
}

interface SceneLayer {
  index: number;
  canvas: Canvas;
}

interface Overlay {
  canvas: Canvas;
  x: number;
  y: number;
  bottom: number;
}

const CAPTION = { padX: 34, padY: 26, radius: 28, maxPx: 58, minPx: 36, gapAbove: 36 } as const;

export class Stage {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly totalFrames: number;
  readonly crossfadeFrames: number;
  readonly timings: SceneTiming[];
  /** Characters that were left out because no bundled font has them. */
  readonly dropped = new Set<string>();

  private readonly spec: ResolvedSpec;
  private readonly images: Image[];
  private readonly brand: BrandColors;
  private readonly column: { left: number; width: number; center: number };
  private readonly overlay: Overlay;
  /** Drawn instead of `overlay` while a presenter clip is on screen (the same one when the badge already fits). */
  private readonly clipOverlay: Overlay;
  private readonly captions: CaptionLayout[][];
  private readonly slots: (SceneLayer | null)[] = [null, null];
  private readonly slotCanvases: Canvas[] = [];
  /** The current frame of a scene's presenter clip; two in turn, like the content layers. */
  private readonly clipSlots: (SceneLayer | null)[] = [null, null];

  constructor(spec: ResolvedSpec, images: Image[]) {
    this.spec = spec;
    this.images = images;
    this.brand = spec.brand;
    this.width = spec.width;
    this.height = spec.height;
    this.fps = spec.fps;
    const columnWidth = spec.width - SAFE.left - SAFE.right;
    this.column = { left: SAFE.left, width: columnWidth, center: SAFE.left + columnWidth / 2 };

    // Scene boundaries in whole frames; the last scene absorbs the rounding.
    const { timings, totalFrames } = sceneTimings(spec.scenes.map((scene) => scene.durationMs), spec.fps);
    this.timings = timings;
    this.totalFrames = totalFrames;
    this.crossfadeFrames = crossfadeFrameCount(spec.crossfadeMs, spec.fps, timings);

    this.overlay = this.buildOverlay(spec.presenter);
    this.clipOverlay = spec.clipPresenter ? this.buildOverlay(spec.clipPresenter) : this.overlay;
    this.captions = spec.scenes.map((scene) => this.layoutCaptions(scene));
  }

  private context(canvas: Canvas): Ctx {
    const g = canvas.getContext('2d');
    g.lang = 'en';
    g.textBaseline = 'alphabetic';
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    return g;
  }

  /** Text that the given family can draw; anything else is noted in `dropped`. */
  private clean(text: string, family: string): string {
    const cleaned = cleanForFont(text, coverage.get(family) ?? new Set());
    for (const char of cleaned.dropped) this.dropped.add(char);
    return cleaned.text;
  }

  /* ── persistent overlay: disclosure label + presenter plate ── */

  private buildOverlay(presenter: { name: string; badge?: string } | undefined): Overlay {
    const plateH = 54;
    const gap = 14;
    const pad = 16; // room for the shadow
    const hasPlate = Boolean(presenter);
    const maxText = this.column.width - 52;
    const scratch = this.context(createCanvas(8, 8));

    // Disclosure label: always drawn in full. It wraps onto more lines rather than being cut
    // short, because the end of a label is often the part that matters ("... AI presenter").
    const label = this.clean(this.spec.disclosureLabel, SANS);
    const fit = fitDisclosure(scratch, label, maxText);
    const pillH = fit.lines.length === 1 ? 64 : fit.lines.length * fit.lineHeight + 28;
    const canvas = createCanvas(this.column.width + pad * 2, pillH + (hasPlate ? gap + plateH : 0) + pad * 2);
    const g = this.context(canvas);
    g.font = font(fit.px, 700, SANS);
    const pillW = Math.ceil(Math.max(...fit.lines.map((line) => g.measureText(line).width))) + 52;
    const radius = Math.min(pillH / 2, 32);
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.35)';
    g.shadowBlur = 12;
    g.shadowOffsetY = 2;
    g.beginPath();
    g.roundRect(pad, pad, pillW, pillH, radius);
    g.fillStyle = rgba(this.brand.ink, 0.9);
    g.fill();
    g.restore();
    g.lineWidth = 2;
    g.strokeStyle = 'rgba(255,255,255,0.55)';
    g.beginPath();
    g.roundRect(pad + 1, pad + 1, pillW - 2, pillH - 2, radius - 1);
    g.stroke();
    g.fillStyle = '#FFFFFF';
    g.textBaseline = 'middle';
    const firstLineY = pad + pillH / 2 - ((fit.lines.length - 1) * fit.lineHeight) / 2 + 2;
    fit.lines.forEach((line, i) => g.fillText(line, pad + 26, firstLineY + i * fit.lineHeight));

    // Presenter name plate
    if (presenter) {
      const y = pad + pillH + gap;
      const name = this.clean(presenter.name, SANS);
      const badge = presenter.badge ? this.clean(presenter.badge, MONO).toUpperCase() : '';
      g.font = font(28, 700, SANS);
      const nameShown = ellipsize(g, name, maxText * 0.55);
      const nameW = g.measureText(nameShown).width;
      g.font = font(22, 500, MONO);
      const badgeShown = badge ? ellipsize(g, badge, maxText - nameW - 24) : '';
      const badgeW = badgeShown ? g.measureText(badgeShown).width : 0;
      const plateW = Math.ceil(22 + nameW + (badgeShown ? 18 + badgeW : 0) + 22);
      g.save();
      g.shadowColor = 'rgba(0,0,0,0.3)';
      g.shadowBlur = 10;
      g.shadowOffsetY = 2;
      g.beginPath();
      g.roundRect(pad, y, plateW, plateH, 14);
      g.fillStyle = 'rgba(255,255,255,0.94)';
      g.fill();
      g.restore();
      g.fillStyle = this.brand.violet;
      g.beginPath();
      g.roundRect(pad, y, 8, plateH, [14, 0, 0, 14]);
      g.fill();
      g.textBaseline = 'middle';
      g.fillStyle = this.brand.ink;
      g.font = font(28, 700, SANS);
      g.fillText(nameShown, pad + 22, y + plateH / 2 + 2);
      if (badgeShown) {
        g.fillStyle = this.brand.slate;
        g.font = font(22, 500, MONO);
        g.fillText(badgeShown, pad + 22 + nameW + 18, y + plateH / 2 + 2);
      }
    }
    const x = SAFE.left - pad;
    const y = SAFE.top - pad;
    return { canvas, x, y, bottom: y + canvas.height - pad };
  }

  /* ── captions ── */

  private layoutCaptions(scene: ResolvedScene): CaptionLayout[] {
    if (!scene.burnCaption) return [];
    const scratch = this.context(createCanvas(8, 8));
    const boxW = this.column.width;
    const layouts: CaptionLayout[] = [];
    for (const cue of scene.captionCues) {
      const lines = this.clean(cue.text, SANS)
        .split('\n')
        .filter((line) => line.trim());
      if (!lines.length) continue;
      const px = fitLines(scratch, lines, boxW - CAPTION.padX * 2, CAPTION.maxPx, CAPTION.minPx, 700, SANS);
      scratch.font = font(px, 700, SANS);
      const fitted = lines.map((line) => ellipsize(scratch, line, boxW - CAPTION.padX * 2));
      const lineHeight = Math.round(px * 1.18);
      const boxH = fitted.length * lineHeight + CAPTION.padY * 2;
      layouts.push({
        startMs: cue.startMs,
        endMs: cue.endMs,
        px,
        lineHeight,
        lines: fitted,
        box: { x: this.column.left, y: this.height - SAFE.bottom - boxH, w: boxW, h: boxH },
      });
    }
    return layouts;
  }

  private drawCaption(g: Ctx, layout: CaptionLayout): void {
    const { box } = layout;
    g.beginPath();
    g.roundRect(box.x, box.y, box.w, box.h, CAPTION.radius);
    g.fillStyle = rgba(this.brand.ink, 0.88);
    g.fill();
    g.font = font(layout.px, 700, SANS);
    g.textAlign = 'center';
    g.textBaseline = 'alphabetic';
    g.fillStyle = '#FFFFFF';
    layout.lines.forEach((line, i) => {
      g.fillText(line, box.x + box.w / 2, box.y + CAPTION.padY + layout.lineHeight * (i + 1) - Math.round(layout.px * 0.26));
    });
    g.textAlign = 'left';
  }

  /* ── scene content ── */

  private drawBackground(g: Ctx, background: ResolvedBackground): void {
    if (background.kind === 'solid') {
      g.fillStyle = background.color;
    } else {
      const gradient = background.direction === 'vertical' ? g.createLinearGradient(0, 0, 0, this.height) : g.createLinearGradient(0, 0, this.width, this.height);
      gradient.addColorStop(0, background.from);
      gradient.addColorStop(1, background.to);
      g.fillStyle = gradient;
    }
    g.fillRect(0, 0, this.width, this.height);
  }

  /** Draw one image layer into `area` (frame pixels). */
  private drawImageLayer(g: Ctx, layer: ResolvedImageLayer, area: Rect): void {
    const image = this.images[layer.image];
    if (!image) return;
    const crop = layer.crop ?? { x: 0, y: 0, w: 1, h: 1 };
    const cx0 = Math.min(1, Math.max(0, crop.x));
    const cy0 = Math.min(1, Math.max(0, crop.y));
    const cx1 = Math.min(1, Math.max(0, crop.x + crop.w));
    const cy1 = Math.min(1, Math.max(0, crop.y + crop.h));
    let sx = cx0 * image.width;
    let sy = cy0 * image.height;
    let sw = Math.max(1, (cx1 - cx0) * image.width);
    let sh = Math.max(1, (cy1 - cy0) * image.height);

    let dest: Rect;
    if (layer.fit === 'cover') {
      // Fill the area; trim what does not fit from the source, centered.
      const scale = Math.max(area.w / sw, area.h / sh);
      const visibleW = area.w / scale;
      const visibleH = area.h / scale;
      sx += (sw - visibleW) / 2;
      sy += (sh - visibleH) / 2;
      sw = visibleW;
      sh = visibleH;
      dest = { ...area };
    } else {
      const scale = Math.min(area.w / sw, area.h / sh);
      const dw = Math.round(sw * scale);
      const dh = Math.round(sh * scale);
      dest = { x: Math.round(area.x + (area.w - dw) / 2), y: Math.round(area.y + (area.h - dh) / 2), w: dw, h: dh };
    }
    const radius = layer.card ? 24 : 0;

    g.save();
    if (layer.card) {
      g.shadowColor = 'rgba(15,23,42,0.28)';
      g.shadowBlur = 40;
      g.shadowOffsetY = 16;
      g.beginPath();
      g.roundRect(dest.x, dest.y, dest.w, dest.h, radius);
      g.fillStyle = '#FFFFFF';
      g.fill();
      g.shadowColor = 'transparent';
    }
    g.beginPath();
    g.roundRect(dest.x, dest.y, dest.w, dest.h, radius);
    g.clip();
    g.drawImage(image, sx, sy, sw, sh, dest.x, dest.y, dest.w, dest.h);

    // Source-image fractions → frame pixels, through the crop.
    const toFrameX = (fx: number) => dest.x + ((fx * image.width - sx) / sw) * dest.w;
    const toFrameY = (fy: number) => dest.y + ((fy * image.height - sy) / sh) * dest.h;

    if (layer.highlight) {
      const h = layer.highlight;
      const x = toFrameX(h.x);
      const y = toFrameY(h.y);
      const w = toFrameX(h.x + h.w) - x;
      const hh = toFrameY(h.y + h.h) - y;
      g.beginPath();
      g.roundRect(x, y, w, hh, 12);
      g.fillStyle = rgba(this.brand.highlight, 0.2);
      g.fill();
      g.lineWidth = 7;
      g.lineJoin = 'round';
      g.strokeStyle = this.brand.highlight;
      g.stroke();
      if (h.label) {
        const label = this.clean(h.label, SANS);
        g.font = font(26, 700, SANS);
        const text = ellipsize(g, label, Math.max(60, dest.w - 40));
        const tagW = g.measureText(text).width + 28;
        const tagX = Math.min(Math.max(dest.x + 6, x), dest.x + dest.w - tagW - 6);
        const tagY = y - 44 >= dest.y + 4 ? y - 44 : y + 8;
        g.beginPath();
        g.roundRect(tagX, tagY, tagW, 38, 10);
        g.fillStyle = this.brand.highlight;
        g.fill();
        g.fillStyle = isDark(this.brand.highlight) ? '#FFFFFF' : this.brand.ink;
        g.textBaseline = 'middle';
        g.fillText(text, tagX + 14, tagY + 20);
        g.textBaseline = 'alphabetic';
      }
    }

    for (const note of layer.handwriting) {
      const text = this.clean(note.text, HAND);
      if (!text) continue;
      const x = toFrameX(note.x);
      const y = toFrameY(note.y);
      let px = Math.round(Math.min(96, Math.max(36, dest.w * 0.062)));
      const room = Math.max(80, dest.x + dest.w - x - 16);
      g.font = font(px, 700, HAND);
      while (px > 22 && g.measureText(text).width > room) {
        px -= 2;
        g.font = font(px, 700, HAND);
      }
      g.save();
      g.translate(x, y);
      g.rotate((-2.5 * Math.PI) / 180);
      g.fillStyle = this.brand.pen;
      g.fillText(text, 0, 0);
      g.restore();
    }
    g.restore();
  }

  private relToFrame(rect: RelRect): Rect {
    const x0 = Math.min(1, Math.max(0, rect.x));
    const y0 = Math.min(1, Math.max(0, rect.y));
    const x1 = Math.min(1, Math.max(0, rect.x + rect.w));
    const y1 = Math.min(1, Math.max(0, rect.y + rect.h));
    return { x: x0 * this.width, y: y0 * this.height, w: Math.max(1, (x1 - x0) * this.width), h: Math.max(1, (y1 - y0) * this.height) };
  }

  private drawContent(canvas: Canvas, sceneIndex: number): void {
    const scene = this.spec.scenes[sceneIndex]!;
    const g = this.context(canvas);
    g.globalAlpha = 1;
    this.drawBackground(g, scene.background);

    const dark = backgroundIsDark(scene.background);
    const colors = dark
      ? { headline: '#FFFFFF', body: 'rgba(255,255,255,0.88)', eyebrow: this.brand.mint, badgeBg: this.brand.mint, badgeText: this.brand.ink, ctaBg: '#FFFFFF', ctaText: this.brand.ink }
      : { headline: this.brand.ink, body: this.brand.slate, eyebrow: this.brand.violet, badgeBg: this.brand.violet, badgeText: '#FFFFFF', ctaBg: this.brand.ink, ctaText: '#FFFFFF' };

    // Content stays below the persistent overlay (with room for the zoom) and above the captions.
    const top = this.overlay.bottom + 64;
    const captionTop = Math.min(this.height - SAFE.bottom, ...this.captions[sceneIndex]!.map((c) => c.box.y));
    const bottom = this.captions[sceneIndex]!.length ? captionTop - CAPTION.gapAbove : this.height - SAFE.bottom;
    const { left, width, center } = this.column;

    // Measure the text stack first; images take what is left.
    const blocks: { height: number; gap: number; draw: (y: number) => void }[] = [];
    if (scene.eyebrow) {
      const text = this.clean(scene.eyebrow, MONO).toUpperCase();
      if (text) {
        blocks.push({
          height: 36,
          gap: 22,
          draw: (y) => {
            g.font = font(30, 500, MONO);
            g.letterSpacing = '2px';
            g.fillStyle = colors.eyebrow;
            g.textAlign = 'center';
            g.fillText(ellipsize(g, text, width), center, y + 30);
            g.letterSpacing = '0px';
          },
        });
      }
    }
    if (scene.headline) {
      const text = this.clean(scene.headline, DISPLAY);
      if (text) {
        const fit = fitText(g, text, { maxWidth: width, maxLines: 4, maxPx: 96, minPx: 54, weight: 700, family: DISPLAY, lineHeight: 1.1 });
        blocks.push({
          height: fit.lines.length * fit.lineHeight,
          gap: 30,
          draw: (y) => {
            g.font = font(fit.px, 700, DISPLAY);
            g.fillStyle = colors.headline;
            g.textAlign = 'center';
            fit.lines.forEach((line, i) => g.fillText(line, center, y + fit.lineHeight * (i + 1) - Math.round(fit.px * 0.2)));
          },
        });
      }
    }
    if (scene.body) {
      const text = this.clean(scene.body, SANS);
      if (text) {
        const fit = fitText(g, text, { maxWidth: width, maxLines: 7, maxPx: 46, minPx: 34, weight: 400, family: SANS, lineHeight: 1.32 });
        blocks.push({
          height: fit.lines.length * fit.lineHeight,
          gap: 40,
          draw: (y) => {
            g.font = font(fit.px, 400, SANS);
            g.fillStyle = colors.body;
            g.textAlign = 'center';
            fit.lines.forEach((line, i) => g.fillText(line, center, y + fit.lineHeight * (i + 1) - Math.round(fit.px * 0.3)));
          },
        });
      }
    }
    if (scene.badge) {
      const text = this.clean(scene.badge, DISPLAY);
      if (text) {
        const px = fitLines(g, [text], width - 120, 88, 48, 700, DISPLAY);
        blocks.push({
          height: 140,
          gap: 40,
          draw: (y) => {
            g.font = font(px, 700, DISPLAY);
            const w = Math.min(width, g.measureText(text).width + 120);
            g.beginPath();
            g.roundRect(center - w / 2, y, w, 140, 70);
            g.fillStyle = colors.badgeBg;
            g.fill();
            g.fillStyle = colors.badgeText;
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillText(ellipsize(g, text, width - 120), center, y + 74);
            g.textBaseline = 'alphabetic';
          },
        });
      }
    }
    if (scene.cta) {
      const text = this.clean(scene.cta, SANS);
      if (text) {
        const px = fitLines(g, [text], width - 100, 46, 32, 700, SANS);
        blocks.push({
          height: 112,
          gap: 0,
          draw: (y) => {
            g.font = font(px, 700, SANS);
            const w = Math.min(width, g.measureText(text).width + 100);
            g.beginPath();
            g.roundRect(center - w / 2, y, w, 112, 56);
            g.fillStyle = colors.ctaBg;
            g.fill();
            g.fillStyle = colors.ctaText;
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillText(ellipsize(g, text, width - 100), center, y + 58);
            g.textBaseline = 'alphabetic';
          },
        });
      }
    }
    const stackHeight = blocks.reduce((sum, block, i) => sum + block.height + (i < blocks.length - 1 ? block.gap : 0), 0);

    const placed = scene.images.filter((layer) => layer.placement);
    const flowing = scene.images.filter((layer) => !layer.placement);
    let textTop: number;
    if (flowing.length) {
      textTop = top;
      const imageTop = blocks.length ? Math.min(top + stackHeight + 48, bottom - 260) : top;
      const rowGap = 28;
      const rowHeight = (bottom - imageTop - rowGap * (flowing.length - 1)) / flowing.length;
      for (const layer of placed) this.drawImageLayer(g, layer, this.relToFrame(layer.placement!));
      flowing.forEach((layer, i) => {
        this.drawImageLayer(g, layer, { x: left, y: imageTop + i * (rowHeight + rowGap), w: width, h: Math.max(40, rowHeight) });
      });
    } else {
      for (const layer of placed) this.drawImageLayer(g, layer, this.relToFrame(layer.placement!));
      // A little above the middle reads as centered on a tall frame.
      textTop = Math.max(top, top + (bottom - top - stackHeight) * 0.42);
    }

    let y = textTop;
    for (const block of blocks) {
      block.draw(y);
      y += block.height + block.gap;
    }
    g.textAlign = 'left';
  }

  /** The content layer of a scene. Two canvases are reused in turn: only the current scene and the one before it are ever needed. */
  private layer(sceneIndex: number): SceneLayer {
    const slot = sceneIndex % 2;
    const held = this.slots[slot];
    if (held && held.index === sceneIndex) return held;
    const canvas = (this.slotCanvases[slot] ??= createCanvas(this.width, this.height));
    this.drawContent(canvas, sceneIndex);
    const layer = { index: sceneIndex, canvas };
    this.slots[slot] = layer;
    return layer;
  }

  /** The frame of a scene's presenter clip handed over last, if it is still held. */
  private clipFrame(sceneIndex: number): Canvas | null {
    const held = this.clipSlots[sceneIndex % 2];
    return held && held.index === sceneIndex ? held.canvas : null;
  }

  /**
   * Hand over the current frame of a scene's presenter clip: RGBA, width × height, already
   * scaled and cropped to the frame. It is drawn by every `drawFrame` until the next one.
   */
  setClipFrame(sceneIndex: number, rgba: Uint8Array): void {
    const expected = this.width * this.height * 4;
    if (rgba.byteLength !== expected) throw new Error(`A presenter clip frame must be ${expected} bytes of RGBA; got ${rgba.byteLength}.`);
    const slot = sceneIndex % 2;
    const held = (this.clipSlots[slot] ??= { index: sceneIndex, canvas: createCanvas(this.width, this.height) });
    held.index = sceneIndex;
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    held.canvas.getContext('2d').putImageData(new ImageData(pixels, this.width, this.height), 0, 0);
  }

  /** True when the scene shows a presenter clip. */
  showsClip(sceneIndex: number): boolean {
    return Boolean(this.spec.scenes[sceneIndex]?.video);
  }

  /**
   * How many frames of its clip a presenter scene shows: its own frames, plus the fade into the
   * next scene. When the next scene shows a clip too, the clip holds its last frame under that
   * fade instead, so only one clip is ever being decoded.
   */
  clipFramesNeeded(sceneIndex: number): number {
    const timing = this.timings[sceneIndex]!;
    const next = this.spec.scenes[sceneIndex + 1];
    return timing.frames + (next && !next.video ? this.crossfadeFrames : 0);
  }

  /** What frame `frame` shows, in drawing order (see ./timeline). */
  framePlan(frame: number): FrameStep[] {
    return planFrame(frame, this.timings, this.crossfadeFrames);
  }

  /** A presenter scene's caption has no gaps between cues: each one stays until the next begins. */
  private clipCaption(sceneIndex: number, localFrame: number): CaptionLayout | undefined {
    const localMs = (localFrame * 1000) / this.fps;
    let shown: CaptionLayout | undefined;
    for (const layout of this.captions[sceneIndex]!) if (!shown || localMs >= layout.startMs) shown = layout;
    return shown;
  }

  private drawScene(g: Ctx, sceneIndex: number, localFrame: number, alpha: number): void {
    const scene = this.spec.scenes[sceneIndex]!;
    const timing = this.timings[sceneIndex]!;
    // A presenter scene shows its clip's current frame; without one (a still drawn where FFmpeg
    // is missing) its plain background stands in.
    const picture = (scene.video ? this.clipFrame(sceneIndex) : null) ?? this.layer(sceneIndex).canvas;
    // The scene keeps moving while the next one fades in over it.
    const clipFrames = timing.frames + this.crossfadeFrames;
    const linear = Math.min(1, Math.max(0, localFrame / Math.max(1, clipFrames - 1)));
    const p = (1 - Math.cos(Math.PI * linear)) / 2;
    let zoom = 1;
    let anchorY = 0.5;
    if (scene.motion === 'zoom-in') zoom = 1 + MOTION_AMOUNT * p;
    else if (scene.motion === 'zoom-out') zoom = 1 + MOTION_AMOUNT - MOTION_AMOUNT * p;
    else if (scene.motion === 'pan-down') {
      zoom = 1 + MOTION_AMOUNT;
      anchorY = p;
    } else if (scene.motion === 'pan-up') {
      zoom = 1 + MOTION_AMOUNT;
      anchorY = 1 - p;
    }
    const dw = this.width * zoom;
    const dh = this.height * zoom;
    g.globalAlpha = alpha;
    // Fractional offsets: the motion is smooth, with no whole-pixel steps.
    g.drawImage(picture, -(dw - this.width) / 2, -(dh - this.height) * anchorY, dw, dh);

    if (!scene.video) {
      const localMs = (localFrame * 1000) / this.fps;
      const caption = this.captions[sceneIndex]!.find((c) => localMs >= c.startMs && localMs < c.endMs);
      if (caption) this.drawCaption(g, caption);
    }
    g.globalAlpha = 1;
  }

  /**
   * Draw frame `frame` (0-based) of the whole video onto `g`. A presenter scene on the frame
   * needs its clip frame handed over first (`setClipFrame`).
   */
  drawFrame(g: Ctx, frame: number): void {
    const plan = this.framePlan(frame);
    for (const step of plan) this.drawScene(g, step.scene, step.local, step.alpha);
    // A presenter scene's caption: on every one of its frames, at full strength, over the picture.
    const own = plan[plan.length - 1]!;
    if (this.showsClip(own.scene)) {
      const caption = this.clipCaption(own.scene, own.local);
      if (caption) this.drawCaption(g, caption);
    }
    // Last, on every frame: disclosure label and presenter plate.
    const overlay = plan.some((step) => this.showsClip(step.scene)) ? this.clipOverlay : this.overlay;
    g.drawImage(overlay.canvas, overlay.x, overlay.y);
  }

  /** A frame in the middle of a scene, fully faded in (used for stills and thumbnails). */
  middleFrameOf(sceneIndex: number): number {
    return middleFrame(this.timings[sceneIndex]!, this.crossfadeFrames);
  }

  newFrameCanvas(): { canvas: Canvas; g: Ctx } {
    const canvas = createCanvas(this.width, this.height);
    return { canvas, g: this.context(canvas) };
  }

  warnings(): string[] {
    if (this.dropped.size === 0) return [];
    const list = [...this.dropped].slice(0, 12).join(' ');
    return [
      `${this.dropped.size} ${this.dropped.size === 1 ? 'character is' : 'characters are'} not in the video fonts and ${this.dropped.size === 1 ? 'was' : 'were'} left out: ${list}`,
    ];
  }
}
