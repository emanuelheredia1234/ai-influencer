/**
 * Pause control (REQUIREMENTS W3): stop marketing work, keep the essential work running.
 * The switch itself is core's `pauseWorkspace` / `resumeWorkspace`; this module explains it.
 */
import { z } from 'zod';
import { getPauseState, listJobs, pauseWorkspace, requireRole, resumeWorkspace, type Ctx, type PauseResult } from '@/server/core';
import { scheduleWeeklyReview } from './weekly';

/** What a pause stops. */
export const PAUSE_STOPS = [
  'Queued marketing jobs are cancelled: previews, drafts, renders, exports, quality checks, publishing, metrics imports and reviews.',
  'Running marketing jobs are asked to stop at their next checkpoint.',
  'Nothing new is drafted, rendered or published until you resume.',
];

/** What keeps running while paused (REQUIREMENTS W3). */
export const PAUSE_KEEPS = [
  'Payment reconciliation: payment events are verified and matched to orders.',
  'Delivery of paid purchases: buyers still receive their download.',
  'Opt-outs: consent choices and unsubscribes are honored.',
  'Refunds: refunds and disputes are recorded and reconciled.',
];

export interface PauseOverview {
  pausedAt: Date | null;
  reason: string | null;
  pausedBy: string | null;
  queuedMarketing: number;
  runningMarketing: number;
  queuedEssential: number;
}

export async function pauseOverview(ctx: Ctx): Promise<PauseOverview> {
  requireRole(ctx, 'viewer');
  const state = await getPauseState(ctx);
  const marketing = await listJobs(ctx, { category: 'marketing', status: ['queued', 'running'], limit: 200 });
  const essential = await listJobs(ctx, { category: 'essential', status: 'queued', limit: 200 });
  return {
    pausedAt: state.pausedAt,
    reason: state.reason,
    pausedBy: state.pausedBy,
    queuedMarketing: marketing.filter((j) => j.status === 'queued').length,
    runningMarketing: marketing.filter((j) => j.status === 'running').length,
    queuedEssential: essential.length,
  };
}

const reasonSchema = z.string().trim().max(200, 'Keep the reason under 200 characters.').optional();

/** Pause marketing work. Owner only. */
export async function pauseMarketing(ctx: Ctx, reason?: string): Promise<PauseResult> {
  requireRole(ctx, 'owner');
  return pauseWorkspace(ctx, reasonSchema.parse(reason) || 'Paused by the owner');
}

/**
 * Resume marketing work. Cancelled jobs stay cancelled; start them again deliberately. The one
 * exception is this week's review: the studio's own recurring proposal is queued again (when it
 * has not been stored yet), so a pause does not cost the owner the week's decision. Owner only.
 */
export async function resumeMarketing(ctx: Ctx): Promise<{ changed: boolean }> {
  requireRole(ctx, 'owner');
  const result = await resumeWorkspace(ctx);
  await scheduleWeeklyReview(ctx);
  return result;
}
