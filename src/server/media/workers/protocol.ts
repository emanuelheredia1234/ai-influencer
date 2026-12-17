/**
 * Messages between the calling thread and the two worker entries (`pdf-worker`, `video-worker`).
 * Types only: this file is erased at build time and adds nothing to the worker bundles.
 */
import type { RelRect } from '@/db/types';
import type { MediaErrorCode } from '../errors';
import type { DocxExtraction } from './docx-core';
import type { HtmlExtraction, HtmlExtractOptions } from './html-core';

/* ───────────── shared ───────────── */

export interface WorkerFailure {
  code: MediaErrorCode;
  message: string;
  /** Technical detail for logs (an FFmpeg error tail, for example). Not shown to the owner. */
  detail?: string;
}

/* ───────────── PDF ───────────── */

export interface PdfTextSpan {
  text: string;
  rect: RelRect;
}

export interface PdfLine {
  text: string;
  /** Position on the page as fractions of its width and height, origin top-left. */
  rect: RelRect;
  /** The text runs that make up the line, left to right (column headers, table cells). */
  spans: PdfTextSpan[];
}

export interface PdfPage {
  /** 1-based. */
  pageNo: number;
  text: string;
  lines: PdfLine[];
  /** Non-space characters. */
  charCount: number;
  /** Almost no text and at least one painted image: a scan that needs text recognition. */
  looksScanned: boolean;
  widthPt: number;
  heightPt: number;
}

export interface PdfExtraction {
  pageCount: number;
  pages: PdfPage[];
  meta: { title?: string; author?: string; encrypted: boolean };
  /** True when most pages have no text layer and at least one of them looks like a scan. */
  looksScanned: boolean;
  warnings: string[];
}

export interface PdfPageImage {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface PdfjsAssetDirs {
  standardFontDataUrl: string;
  cMapUrl: string;
  wasmUrl: string;
  iccUrl: string;
}

export interface PdfWorkerLimits {
  maxPages: number;
  maxCharsPerPage: number;
  /** Fewer non-space characters than this means the page has no usable text layer. */
  minCharsForTextPage: number;
  /** Largest image pdf.js may decode, in pixels. Larger images are skipped. */
  maxImagePixels: number;
  /** Largest page render, in pixels. */
  maxRenderPixels: number;
}

export type PdfWorkerData =
  | { op: 'extract'; bytes: Uint8Array; assets: PdfjsAssetDirs; limits: PdfWorkerLimits }
  | { op: 'render'; bytes: Uint8Array; assets: PdfjsAssetDirs; limits: PdfWorkerLimits; pageNo: number; width: number };

export type PdfWorkerReply =
  | { ok: true; op: 'extract'; result: PdfExtraction }
  | { ok: true; op: 'render'; result: PdfPageImage }
  | { ok: false; error: WorkerFailure };

/* ───────────── HTML and DOCX ───────────── */

export type ParseWorkerData =
  | { op: 'html'; html: string; baseUrl: string; options: HtmlExtractOptions }
  | { op: 'docx'; bytes: Uint8Array; maxChars: number };

export type ParseWorkerReply =
  | { ok: true; op: 'html'; result: HtmlExtraction }
  | { ok: true; op: 'docx'; result: DocxExtraction }
  | { ok: false; error: WorkerFailure };

/* ───────────── video ───────────── */

export interface BrandColors {
  ink: string;
  violet: string;
  lavender: string;
  mint: string;
  wash: string;
  mist: string;
  slate: string;
  line: string;
  /** Light page background. */
  paper: string;
  /** Marker color for highlights. */
  highlight: string;
  /** Pen color for sample handwriting. */
  pen: string;
}

export type SceneMotion = 'none' | 'zoom-in' | 'zoom-out' | 'pan-up' | 'pan-down';

export type ResolvedBackground =
  | { kind: 'solid'; color: string }
  | { kind: 'gradient'; from: string; to: string; direction: 'vertical' | 'diagonal' };

export interface ResolvedImageLayer {
  /** Index into `VideoJob.images`. */
  image: number;
  /** Where the image goes on the frame, in frame fractions. Absent = the free area under the text. */
  placement?: RelRect;
  fit: 'contain' | 'cover';
  /** Part of the source image to show. */
  crop?: RelRect;
  /** White rounded card with a shadow behind the image. */
  card: boolean;
  /** In fractions of the source image (before cropping). */
  highlight?: RelRect & { label?: string };
  /** In fractions of the source image (before cropping); the point is the start of the baseline. */
  handwriting: { text: string; x: number; y: number }[];
}

/** A presenter clip shown as a scene's background, one decoded frame per video frame. */
export interface ResolvedClipLayer {
  /** Index into the clip files the worker receives (`clipFiles`). */
  clip: number;
  /** Scaled to fill the 9:16 frame; what does not fit is cropped evenly. */
  fit: 'cover';
  /** Length of the clip's video track as stored in the MP4. The decoder counts the real frames. */
  durationMs: number;
  /**
   * Set for an HD clip that does not say how its colors are encoded: it is read as BT.709, as
   * players do, instead of FFmpeg's BT.601 default (which shifts skin tones).
   */
  matrix?: 'bt709';
}

export interface ResolvedScene {
  id: string;
  durationMs: number;
  background: ResolvedBackground;
  /**
   * Presenter clip drawn instead of the content layer. Such a scene has no text or image layers;
   * its caption is drawn on every one of its frames, unfaded, with the disclosure label and the
   * presenter plate over it.
   */
  video?: ResolvedClipLayer;
  eyebrow?: string;
  headline?: string;
  body?: string;
  /** Short emphasized value, drawn as a pill (a verified price, for example). */
  badge?: string;
  /** Call-to-action label, drawn as a button shape. */
  cta?: string;
  images: ResolvedImageLayer[];
  caption?: string;
  burnCaption: boolean;
  /** Caption cues for this scene, timed from the scene's start. Drawn only when `burnCaption` is set. */
  captionCues: { startMs: number; endMs: number; text: string }[];
  motion: SceneMotion;
}

/** A VideoSpec after validation and defaults: everything the frame renderer needs. */
export interface ResolvedSpec {
  width: number;
  height: number;
  fps: number;
  crossfadeMs: number;
  brand: BrandColors;
  disclosureLabel: string;
  presenter?: { name: string; badge?: string };
  /**
   * The name plate drawn while a presenter clip is on screen, when it differs from `presenter`:
   * same name, badge fixed to "FICTIONAL AI HOST".
   */
  clipPresenter?: { name: string; badge: string };
  scenes: ResolvedScene[];
}

export interface FontFace {
  alias: string;
  file: string;
  weight: number;
}

export interface VideoWorkerBase {
  spec: ResolvedSpec;
  /** Image bytes referenced by index from the scenes (PNG, JPEG or WebP). */
  images: Uint8Array[];
  fontsDir: string;
  fonts: FontFace[];
}

export type VideoWorkerData =
  | (VideoWorkerBase & {
      op: 'render';
      ffmpegPath: string;
      /** Complete FFmpeg argument list; the last item is `outFile`. */
      ffmpegArgs: string[];
      outFile: string;
      thumbnailSceneIndex: number;
      /** Shared flag: the calling thread stores 1 to ask the worker to stop and clean up. */
      cancel: Int32Array;
      /** Presenter clip files (MP4), by `ResolvedScene.video.clip`. The worker decodes them with `ffmpegPath`. */
      clipFiles?: string[];
    })
  | (VideoWorkerBase & {
      op: 'still';
      sceneIndex: number;
      outputWidth?: number;
      /**
       * Decoded frames (RGBA, width × height) for scenes that show a presenter clip. A clip scene
       * without one is drawn as its plain background.
       */
      clipFrames?: { scene: number; rgba: Uint8Array }[];
    });

export type VideoWorkerMessage =
  | { type: 'ffmpeg'; pid: number }
  /** A presenter clip decoder started (the calling thread kills it if the render is stopped). */
  | { type: 'decoder'; pid: number }
  /** That decoder has exited and was waited for. */
  | { type: 'decoder_exit'; pid: number }
  | { type: 'progress'; frame: number; totalFrames: number }
  | { type: 'done'; op: 'render'; frames: number; thumbnailPng: Uint8Array; warnings: string[] }
  | { type: 'done'; op: 'still'; png: Uint8Array; width: number; height: number; warnings: string[] }
  | { type: 'error'; error: WorkerFailure };
