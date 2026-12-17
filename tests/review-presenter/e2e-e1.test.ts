/**
 * Review E1, end-to-end lens (identity consistency): every presenter clip starts on the approved
 * keyframe of its framing, so frame 0 of every clip shows the same face (presenter-video design
 * §8: "Every clip starts on the same approved keyframe ... so frame 0 of every clip shows the
 * same face"; the look review promises "Every clip of this character starts from these approved
 * keyframes"). The simulator is the only service in demo and no-key workspaces, so the owner
 * learns the continuity review on its clips.
 *
 * Seen in the browser run: the simulator draws each clip from a silhouette seeded by the
 * appearance text alone. The approved keyframe it is handed is checked by hash and then ignored,
 * so picking another face changes no clip, and the continuity item puts a keyframe beside clip
 * stills that are a different picture.
 *
 * Needs FFmpeg (the simulator encodes its clips with it); skipped otherwise.
 */
import { describe, expect, it } from 'vitest';
import { decodeClipFrame, detectFfmpeg } from '@/server/media';
import { createPresenterSimulator, pseudonymousUser, type ClipSpec, type GenerationOp, type MediaInput } from '@/server/providers/presenter-video';
import { useTestDb as attachTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import { ALLOWED, identityFixture } from '../providers/presenter-video/fake-server';

const ffmpeg = await detectFfmpeg();
// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

/** The colour of the fixture's solid keyframe PNG (`png(seed)` in the fake-server helpers). */
function fixtureColour(seed: number): [number, number, number] {
  return [(seed * 37) % 255, (seed * 91) % 255, (seed * 53) % 255];
}

/** Mean RGB of the top third of an RGBA frame (above the simulator's banner and the caption area). */
function topThirdMean(rgba: Uint8Array, width: number, height: number): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = 0; y < Math.floor(height / 3); y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      r += rgba[i]!;
      g += rgba[i + 1]!;
      b += rgba[i + 2]!;
      n++;
    }
  }
  return [r / n, g / n, b / n];
}

const distance = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

async function firstFrameOfSimulatedClip(keyframe: MediaInput, framing: ClipSpec['framing'], key: string): Promise<Uint8Array> {
  const clock = fixedClock('2026-12-16T12:00:00.000Z');
  const { ctx } = await createTestWorkspace({ now: clock.now });
  const sim = createPresenterSimulator(ctx, { cost: { currency: 'USD' }, reserveMargin: 0.25 });
  const fx = await identityFixture('simulator');
  const identity = { ...fx.identity, keyframes: { ...fx.identity.keyframes, [framing]: { assetId: keyframe.assetId, sha256: keyframe.sha256 } } };
  const clip: ClipSpec = { sceneId: 'hook', line: 'Here is a quick tour of Monday Map.', speech: 'lip_sync', framing, camera: 'static', action: 'talks_to_camera', durationMs: 3_000 };
  const op: GenerationOp = { type: 'clip', identity, clip, inputs: { keyframe, references: [fx.front, fx.side] } };
  const prepared = await sim.prepare(op, { user: pseudonymousUser(ctx.workspaceId), allowedNames: ALLOWED });
  const out = await sim.submit(prepared, { idempotencyKey: key });
  if (out.kind !== 'accepted') throw new Error(`The simulator did not take the clip: ${JSON.stringify(out)}`);
  clock.advance(5_000);
  const done = await sim.poll({ providerRequestId: out.providerRequestId, op: 'clip' });
  if (done.kind !== 'succeeded') throw new Error(`Expected a finished clip, got ${done.kind}`);
  const file = await sim.download(done.outputs[0]!, { op: 'clip' });
  expect(file.kind).toBe('mp4');
  const frame = await decodeClipFrame(file.bytes, 0, { width: 72, height: 128 });
  if (!frame) throw new Error('The simulated clip has no first frame.');
  return frame;
}

describe.skipIf(!ffmpeg.ok)('e2e: a simulated presenter clip starts on the approved keyframe', () => {
  it('frame 0 of a close-up clip shows the close-up keyframe it was given', async () => {
    const fx = await identityFixture('simulator');
    const frame = await firstFrameOfSimulatedClip(fx.closeUp, 'close_up', 'ais.review.clip.kf.1');
    const seen = topThirdMean(frame, 72, 128);
    // The fixture keyframe is one solid colour; the clip's first frame should be that picture.
    expect(distance(seen, fixtureColour(3)), `frame 0 is rgb(${seen.map(Math.round).join(', ')}), the keyframe rgb(${fixtureColour(3).join(', ')})`).toBeLessThan(40);
  }, 60_000);

  it('another approved face gives another first frame (the clip follows the keyframe, not the appearance text)', async () => {
    const fx = await identityFixture('simulator');
    const a = await firstFrameOfSimulatedClip(fx.closeUp, 'close_up', 'ais.review.clip.kf.2');
    const b = await firstFrameOfSimulatedClip(fx.medium, 'close_up', 'ais.review.clip.kf.3');
    expect(distance(topThirdMean(a, 72, 128), topThirdMean(b, 72, 128))).toBeGreaterThan(20);
  }, 60_000);
});
