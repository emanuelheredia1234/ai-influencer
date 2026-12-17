/**
 * Review E3, end-to-end lens (the soundtrack lines up): a talking presenter clip whose own sound
 * (xAI lip sync, the simulator) runs past the end of its scene loses the rest of its words, and
 * the render should say so. `RevisionSpec.warnings` is documented as "Notes about the sound (a
 * clip without sound, words cut at a scene's end)", and `buildSoundtrack` warns when a segment
 * is cut. But `soundtrackFor` decodes the clip's sound already cut to the scene length
 * (`decodeClipAudio(clip, { maxMs })`), so the builder never sees the excess and nothing warns:
 * the presenter stops mid-sentence and neither the render nor the quality review says it.
 *
 * Talking xAI and simulator shots are never lengthened to fit their line (only Higgsfield and
 * voice-over lines are spoken at draft time), so a long call to action in a 3 s shot is the
 * ordinary case. Needs FFmpeg; skipped otherwise.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StoryboardScene } from '@/db/types';
import type { Ctx } from '@/server/core';
import { soundtrackFor, type PresenterMedia } from '@/server/creative/presenter-media';
import { detectFfmpeg, type VideoSpec } from '@/server/media';
import { identityFixture } from '../providers/presenter-video/fake-server';

const execFileAsync = promisify(execFile);
const ffmpeg = await detectFfmpeg();
const scratch = mkdtempSync(path.join(os.tmpdir(), 'review-presenter-sound-'));
let clip: Uint8Array;

beforeAll(async () => {
  if (!ffmpeg.ok) return;
  // A 5 s talking clip whose speech (a steady tone here) lasts the whole clip.
  const file = path.join(scratch, 'talking.mp4');
  await execFileAsync(ffmpeg.path, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'color=c=0x5B6CB5:s=720x1280:r=30:d=5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart', file,
  ]);
  clip = new Uint8Array(readFileSync(file));
}, 60_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe.skipIf(!ffmpeg.ok)('e2e: words cut at the end of a presenter shot are reported', () => {
  it('a 3 s talking shot whose clip speaks for 5 s gives a warning about the cut sound', async () => {
    const { identity } = await identityFixture('xai');
    const scene = {
      id: 's6',
      startMs: 0,
      endMs: 3_000,
      onScreen: 'The AI presenter speaks to the camera.',
      line: 'Tap the link in the post to preview Monday Map and see every page before you buy.',
      visual: { kind: 'presenter_shot', presenter: { framing: 'medium', camera: 'static', action: 'talks_to_camera', speech: 'lip_sync' } },
      claimIds: [],
    } satisfies StoryboardScene;
    const spec: VideoSpec = { scenes: [{ id: 's6', durationMs: 3_000, caption: scene.line, video: { mp4: clip } }], disclosure: { label: 'Ad for Monday Map • AI presenter' } };
    const media: PresenterMedia = { clips: new Map([['s6', { mp4: clip }]]), stills: new Map(), generations: new Map(), simulated: false };
    // The clip path reads no stored file, so no workspace is needed.
    const sound = await soundtrackFor({} as Ctx, spec, { storyboard: [scene] }, media, identity);
    expect(sound.audio).not.toBeNull();
    expect(sound.warnings.join(' '), 'two seconds of the presenter speaking were dropped without a word').toMatch(/cut|past the end|longer than the scene/i);
  }, 60_000);
});
