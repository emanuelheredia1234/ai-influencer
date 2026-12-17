/**
 * The video renderer: canvas frames piped to FFmpeg, in a worker thread, with optional
 * presenter clips as scene backgrounds and a soundtrack.
 * Domains reach it through `@/server/providers/video`; this module has no cost logic.
 */
export {
  buildSoundtrack,
  encodeWav,
  pcm16leToWav,
  readWav,
  SOUNDTRACK_FADE_MS,
  SOUNDTRACK_FORMAT,
  wavInfo,
  type Soundtrack,
  type SoundtrackSegment,
  type WavInfo,
} from './audio';
export { decodeClipAudio, decodeClipFrame, extractClipStills, type ClipToolOptions } from './clip';
export { buildEncodeArgs, detectFfmpeg, ENCODE, resolveFfmpegPath, type EncodeJob, type FfmpegInfo } from './ffmpeg';
export { probeVideo, type VideoProbe } from './probe';
export { renderStill, renderVideo, type RenderOptions, type RenderOutput, type RenderProgress } from './render';
export {
  DEFAULT_BRAND,
  PRESENTER_CLIP_BADGE,
  RENDERER_VERSION,
  resolveVideoSpec,
  sceneTimeline,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_LIMITS,
  VIDEO_WIDTH,
  videoInputHash,
  videoSpecSchema,
  type BrandColors,
  type SceneBackground,
  type SceneMotion,
  type SceneTime,
  type SceneTimeline,
  type VideoClipLayer,
  type VideoImageLayer,
  type VideoScene,
  type VideoSoundtrack,
  type VideoSpec,
} from './spec';
export { specFromStoryboard, type StoryboardExtras } from './storyboard';
