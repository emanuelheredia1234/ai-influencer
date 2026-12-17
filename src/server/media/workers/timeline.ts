/**
 * Scene timing in whole frames, shared by the frame renderer (./draw, in the worker) and the
 * calling side (soundtrack offsets, stills of presenter clips). Pure arithmetic: both sides must
 * agree to the frame, or a presenter's voice would drift from the face.
 */

export interface SceneTiming {
  startFrame: number;
  frames: number;
}

/** Scene boundaries in whole frames; the last scene absorbs the rounding. */
export function sceneTimings(durationsMs: readonly number[], fps: number): { timings: SceneTiming[]; totalFrames: number } {
  let clockMs = 0;
  let frame = 0;
  const timings = durationsMs.map((durationMs) => {
    clockMs += durationMs;
    const endFrame = Math.round((clockMs * fps) / 1000);
    const timing = { startFrame: frame, frames: Math.max(1, endFrame - frame) };
    frame = timing.startFrame + timing.frames;
    return timing;
  });
  return { timings, totalFrames: frame };
}

/** Length of the fade between scenes in frames: never more than half the shortest scene. */
export function crossfadeFrameCount(crossfadeMs: number, fps: number, timings: readonly SceneTiming[]): number {
  const shortest = Math.min(...timings.map((t) => t.frames));
  return Math.max(0, Math.min(Math.round((crossfadeMs * fps) / 1000), Math.floor(shortest / 2)));
}

/** A frame in the middle of a scene, after its fade-in (used for stills and thumbnails). */
export function middleFrame(timing: SceneTiming, crossfadeFrames: number): number {
  return timing.startFrame + Math.min(timing.frames - 1, Math.max(crossfadeFrames, Math.floor(timing.frames / 2)));
}

export interface FrameStep {
  scene: number;
  /** Frame number counted from the scene's first frame (past its end while it fades out). */
  local: number;
  alpha: number;
}

/**
 * What one frame shows, in drawing order: the scene the frame belongs to, preceded during a
 * crossfade by the scene before it, which keeps going underneath at full strength.
 */
export function framePlan(frame: number, timings: readonly SceneTiming[], crossfadeFrames: number): FrameStep[] {
  let index = timings.findIndex((t) => frame < t.startFrame + t.frames);
  if (index < 0) index = timings.length - 1;
  const local = frame - timings[index]!.startFrame;
  if (index > 0 && local < crossfadeFrames) {
    const previous = index - 1;
    return [
      { scene: previous, local: frame - timings[previous]!.startFrame, alpha: 1 },
      { scene: index, local, alpha: (local + 1) / (crossfadeFrames + 1) },
    ];
  }
  return [{ scene: index, local, alpha: 1 }];
}
