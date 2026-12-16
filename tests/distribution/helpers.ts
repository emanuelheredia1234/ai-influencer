import type { Ctx } from '@/server/core';
import { runPendingJobs } from '@/server/core';
import {
  approveRender,
  approveScript,
  draftScript,
  HUMAN_ITEMS,
  requestRender,
  runQualityCheck,
  setChecklistItem,
} from '@/server/creative';
import { createPublishingProfile, listAccounts, type AccountView } from '@/server/distribution';
import { registerDistributionJobs } from '@/server/distribution/jobs';
import { setDestinationCheckerForTests, setPublishingProviderForTests } from '@/server/distribution/provider';
import { registerDistributionSimulators } from '@/server/distribution/simulators';
import {
  createPublishingSimulator,
  PublishingError,
  type PublishingProvider,
  type UploadVideoRequest,
} from '@/server/providers/publishing';
import { createLink } from '@/server/traffic';
import { setupMondayMap, useSimulatorRenderer as simulatorRenderer } from '../creative/helpers';

export interface ProviderLog {
  uploads: UploadVideoRequest[];
  cancels: string[];
}

/**
 * Use the publishing simulator through a recording wrapper; `overrides` replace single
 * methods (a scripted provider). Returns the log of what was sent.
 */
export function recordProvider(overrides: (sim: PublishingProvider, log: ProviderLog) => Partial<PublishingProvider> = () => ({})): ProviderLog {
  const log: ProviderLog = { uploads: [], cancels: [] };
  setPublishingProviderForTests((ctx) => {
    const sim = createPublishingSimulator(ctx);
    const wrapped: PublishingProvider = {
      ...sim,
      uploadVideo: async (req) => {
        log.uploads.push(req);
        return sim.uploadVideo(req);
      },
      cancelScheduled: async (jobId) => {
        log.cancels.push(jobId);
        return sim.cancelScheduled(jobId);
      },
    };
    return { ...wrapped, ...overrides(wrapped, log) };
  });
  return log;
}

export function resetProvider(): void {
  setPublishingProviderForTests(null);
  setDestinationCheckerForTests(null);
}

export const notFound = () => new PublishingError('not_found', 'No upload request found with this id.', { httpStatus: 404 });
export const timeoutAfterSend = () =>
  new PublishingError('timeout', 'Upload-Post did not answer in time.', { outcomeUnknown: true });

/**
 * Monday Map in a sample workspace (a simulated clip can be approved only there), with the
 * worked example B01 rendered, quality-checked and approved, a simulated Upload-Post profile
 * with TikTok, Instagram and YouTube accounts, and destination checks answered without network.
 */
export async function setupDistribution(opts: { name?: string } = {}) {
  registerDistributionJobs();
  registerDistributionSimulators();
  const m = await setupMondayMap({ isDemo: true, name: opts.name ?? 'Distribution studio' });
  await simulatorRenderer();
  setDestinationCheckerForTests(async (url, now) => ({ ok: true, checkedAt: now.toISOString(), status: 200, finalUrl: url }));
  const log = recordProvider();

  const rev = await approveScript(m.ctx, (await draftScript(m.ctx, m.worked.id)).id);
  const { render } = await requestRender(m.ctx, rev.id);
  await drain(m.ctx, m.clock);
  await createLink(m.ctx, {
    campaignId: m.campaign.id,
    creativeId: m.worked.id,
    placementCode: 'Q1',
    channel: 'owned_web',
    destination: { kind: 'external', url: 'https://shop.example.com/monday-map' },
    destinationCheck: { ok: true, checkedAt: m.clock.now().toISOString(), status: 200, finalUrl: 'https://shop.example.com/monday-map' },
  });
  const review = await runQualityCheck(m.ctx, render.id);
  for (const h of HUMAN_ITEMS) await setChecklistItem(m.ctx, review.id, { key: h.key, status: h.key === 'audio_rights' ? 'na' : 'pass' });
  await approveRender(m.ctx, render.id);

  await createPublishingProfile(m.ctx, 'mondaymap');
  const accounts = await listAccounts(m.ctx);
  const account = (platform: AccountView['platform']) => accounts.find((a) => a.platform === platform)!;
  return { ...m, render, rev, accounts, account, log, destination: 'https://shop.example.com/monday-map' };
}

export type DistributionSetup = Awaited<ReturnType<typeof setupDistribution>>;

export function drain(ctx: Ctx, clock: { now: () => Date }) {
  return runPendingJobs({ now: clock.now, workspaceId: ctx.workspaceId, max: 300 });
}

/** Move the test clock forward in steps, draining due jobs after each. */
export async function advance(s: { ctx: Ctx; clock: { now: () => Date; advance: (ms: number) => void } }, totalMs: number, stepMs = 15_000) {
  for (let t = 0; t < totalMs; t += stepMs) {
    s.clock.advance(Math.min(stepMs, totalMs - t));
    await drain(s.ctx, s.clock);
  }
}
