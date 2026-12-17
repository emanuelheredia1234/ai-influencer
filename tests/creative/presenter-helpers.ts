/**
 * Helpers for the realistic presenter integration tests: drive the job queue on the test clock,
 * and make an approved simulated look for Nora that the Monday Map campaign then uses.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { campaigns, creatives, jobs } from '@/db/schema';
import type { Ctx } from '@/server/core';
import {
  approveRealisticLook,
  createPresenterVersion,
  finalizeRealisticLook,
  getRealisticLook,
  pickLookFront,
  requestLookCandidates,
  requestLookViews,
  requestLookVoiceSample,
  startRealisticLook,
  type LikenessModelOverride,
  type PresenterVersion,
} from '@/server/creative';
import type { TestClock } from '../helpers/factories';
import { drainAll, type MondayMap } from './helpers';

export const APPEARANCE = 'Adult woman in her thirties, dark bob haircut, green sweater';
export const STYLE_LINE = 'Green sweater, bright daylight desk, soft window light';

/**
 * A stand-in for a real likeness model (an Anthropic or Gemini call), for tests of live presenter
 * steps: it finds no real person and no minor. A live step is refused without a real model, so
 * these tests set it with `setPresenterProviderOverrides({ …, likenessModel })`.
 */
export const passLikenessModel: LikenessModelOverride = () => ({ namesRealPerson: false, describesMinor: false, spans: [] });

/** Queued jobs of the workspace (any type). */
export async function queuedJobs(ctx: Ctx) {
  return withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, ctx.workspaceId), inArray(jobs.status, ['queued']))));
}

/**
 * Run due jobs, move the clock, repeat, until nothing is queued. The simulator finishes a
 * request 4 s after it was sent and polls every ~1 s, so a few rounds settle any step.
 */
export async function settleJobs(m: { ctx: Ctx; clock: TestClock }, opts: { stepMs?: number; rounds?: number } = {}): Promise<number> {
  let ran = 0;
  for (let round = 0; round < (opts.rounds ?? 60); round++) {
    ran += await drainAll(m.ctx, m.clock);
    if ((await queuedJobs(m.ctx)).length === 0) return ran;
    m.clock.advance(opts.stepMs ?? 2_000);
  }
  throw new Error('The job queue did not settle.');
}

/** Point the campaign and its creatives at a character revision. */
export async function pointCampaignAt(m: MondayMap, versionId: string): Promise<void> {
  await m.ctx.db(async (tx) => {
    await tx.update(campaigns).set({ presenterVersionId: versionId }).where(eq(campaigns.id, m.campaign.id));
    await tx.update(creatives).set({ presenterVersionId: versionId }).where(eq(creatives.campaignId, m.campaign.id));
  });
}

/** A new draft revision of Nora with a finished simulated look (not yet approved). */
export async function finishedSimulatedLook(m: MondayMap, opts: { voice?: boolean } = {}): Promise<PresenterVersion> {
  const draft = await createPresenterVersion(m.ctx, m.nora.presenter.id, { changeNote: 'Realistic look' });
  await startRealisticLook(m.ctx, draft.id, {
    provider: 'simulator',
    appearance: APPEARANCE,
    styleLine: STYLE_LINE,
    voice: opts.voice === false ? null : { voiceId: 'sim-calm' },
  });
  await requestLookCandidates(m.ctx, draft.id);
  await settleJobs(m);
  const look = await getRealisticLook(m.ctx, draft.id);
  await pickLookFront(m.ctx, draft.id, look.candidates[0]!.assetId);
  await requestLookViews(m.ctx, draft.id);
  await settleJobs(m);
  if (opts.voice !== false) await requestLookVoiceSample(m.ctx, draft.id);
  const done = await finalizeRealisticLook(m.ctx, draft.id);
  return done.version;
}

/** A finished and approved simulated look; the campaign and its creatives use it. */
export async function approvedSimulatedLook(m: MondayMap, opts: { voice?: boolean } = {}): Promise<PresenterVersion> {
  const version = await finishedSimulatedLook(m, opts);
  const approved = await approveRealisticLook(m.ctx, version.id, { attestLikeness: true, attestVoice: opts.voice !== false });
  await pointCampaignAt(m, approved.id);
  return approved;
}
