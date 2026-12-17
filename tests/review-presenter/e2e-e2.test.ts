/**
 * Review E2, end-to-end lens (identity consistency): the look wizard's "Make the keyframes" step
 * makes a side view and one keyframe per framing, and a keyframe is "the approved first frame of
 * every clip in that framing" (wizard copy; presenter-video design §6.1 step 4, §8). On the
 * simulator (the only service without keys and in demo workspaces) every reference view comes
 * out as the same close-up picture, whatever view was asked for: the side view, the close-up
 * keyframe and the medium keyframe are identical apart from the request id printed in the
 * banner. The quality review's continuity item then shows a close-up "approved keyframe" beside
 * the stills of a medium clip (seen in the browser run on a fresh no-key workspace).
 */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { readAsset, type Ctx } from '@/server/core';
import { lookOf } from '@/server/creative';
import { useTestDb as attachTestDb } from '../helpers/db';
import { setupMondayMap } from '../creative/helpers';
import { finishedSimulatedLook } from '../creative/presenter-helpers';

// One database for this file: PGlite, or Postgres when TEST_DATABASE_URL is set.
attachTestDb({ postgres: true });

/** RGBA pixels of the figure area (the top 55 % of a 9:16 still: above the simulator's banner). */
async function figure(ctx: Ctx, assetId: string): Promise<Uint8ClampedArray> {
  const { bytes } = await readAsset(ctx, assetId, { purpose: 'review' });
  const image = await loadImage(bytes);
  const width = 108;
  const height = 192;
  const canvas = createCanvas(width, height);
  const g = canvas.getContext('2d');
  g.drawImage(image, 0, 0, width, height);
  return g.getImageData(0, 0, width, Math.floor(height * 0.55)).data;
}

function meanAbsDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

describe('e2e: the simulated look makes the views that were asked for', () => {
  it('the medium keyframe and the side view are not the close-up picture again', async () => {
    const m = await setupMondayMap();
    const version = await finishedSimulatedLook(m, { voice: false });
    const look = lookOf(version)!;
    expect(look.provider).toBe('simulator');
    const closeUp = await figure(m.ctx, look.keyframes.close_up!.assetId);
    const medium = await figure(m.ctx, look.keyframes.medium!.assetId);
    const side = await figure(m.ctx, look.references.find((r) => r.role === 'side')!.assetId);
    // A medium shot frames the presenter from the waist up: a different picture from a close-up.
    expect(meanAbsDiff(closeUp, medium), 'the medium keyframe is the close-up picture').toBeGreaterThan(5);
    expect(meanAbsDiff(closeUp, side), 'the side view is the close-up picture').toBeGreaterThan(5);
  }, 120_000);
});
