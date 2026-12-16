/**
 * The video renderer: canvas frames piped to FFmpeg, in a worker thread.
 * Domains reach it through `@/server/providers/video`; this module has no cost logic.
 */
export { buildEncodeArgs, detectFfmpeg, ENCODE, resolveFfmpegPath, type EncodeJob, type FfmpegInfo } from './ffmpeg';
export { probeVideo, type VideoProbe } from './probe';
export { renderStill, renderVideo, type RenderOptions, type RenderOutput, type RenderProgress } from './render';
export {
  DEFAULT_BRAND,
  RENDERER_VERSION,
  resolveVideoSpec,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_LIMITS,
  VIDEO_WIDTH,
  videoInputHash,
  videoSpecSchema,
  type BrandColors,
  type SceneBackground,
  type SceneMotion,
  type VideoImageLayer,
  type VideoScene,
  type VideoSpec,
} from './spec';
export { specFromStoryboard, type StoryboardExtras } from './storyboard';
