/**
 * The owner's queue (REQUIREMENTS Q1–Q4): "What needs attention today?" One queue for the
 * workspace: header tiles from measurement (Q2), then the attention items other domains raise,
 * each with a HELD / REVIEW / DONE chip and exactly one action (Q3), the previews in progress
 * and this week's review.
 */
import type { AttentionKind } from '@/db/types';
import { errorMessage } from '@/lib/errors';
import { countOpenAttention, getPauseState, hasRole, listAttention, requireRole, type Ctx } from '@/server/core';
import { consoleTiles, type ConsoleTiles } from '@/server/measurement';
import { ensureMaintenanceScheduled } from './retention';
import { listPreviewRuns } from './runs';
import type { PreviewRunView } from './types';
import { weeklyReview, type WeeklyReview } from './weekly';

export type QueueChip = 'HELD' | 'REVIEW' | 'DONE' | 'INFO';

const CHIP: Record<AttentionKind, QueueChip> = { held: 'HELD', review: 'REVIEW', done: 'DONE', info: 'INFO' };

export interface QueueItem {
  id: string;
  kind: AttentionKind;
  chip: QueueChip;
  code: string;
  title: string;
  body: string;
  /** Exactly one action per row (Q3). */
  action: { label: string; href: string };
  campaignId: string | null;
  productId: string | null;
  updatedAt: Date;
}

export interface OwnerQueue {
  tiles: ConsoleTiles | null;
  /** Why the tiles could not be computed, if they could not. */
  tilesError: string | null;
  items: QueueItem[];
  counts: Record<AttentionKind, number>;
  pause: { pausedAt: Date | null; reason: string | null };
  /** Campaign previews still running or stopped for a person. */
  previews: PreviewRunView[];
  weekly: WeeklyReview | null;
  weeklyError: string | null;
}

/** Internal links only: an attention item never sends the owner off-site. */
function safeHref(href: string): string {
  return href.startsWith('/') && !href.startsWith('//') ? href : '/app';
}

export async function ownerQueue(ctx: Ctx, opts: { limit?: number; schedule?: boolean } = {}): Promise<OwnerQueue> {
  requireRole(ctx, 'viewer');
  // Recurring work is started from here only for people who may change things: a read-only
  // viewer opening the page causes no writes. (The sweep keeps it going once it runs.)
  if (opts.schedule !== false && hasRole(ctx, 'editor')) {
    try {
      await ensureMaintenanceScheduled(ctx);
    } catch (error) {
      console.error('[operations] could not schedule recurring work:', errorMessage(error));
    }
  }
  let tiles: ConsoleTiles | null = null;
  let tilesError: string | null = null;
  try {
    tiles = await consoleTiles(ctx);
  } catch (error) {
    tilesError = errorMessage(error);
  }
  let weekly: WeeklyReview | null = null;
  let weeklyError: string | null = null;
  try {
    weekly = await weeklyReview(ctx);
  } catch (error) {
    weeklyError = errorMessage(error);
  }
  const attention = await listAttention(ctx, { limit: opts.limit ?? 50 });
  const previews = (await listPreviewRuns(ctx, { limit: 10 })).filter((r) => r.inProgress || r.canResume);
  const pause = await getPauseState(ctx);
  return {
    tiles,
    tilesError,
    items: attention.map((a) => ({
      id: a.id,
      kind: a.kind,
      chip: CHIP[a.kind],
      code: a.code,
      title: a.title,
      body: a.body,
      action: { label: a.actionLabel, href: safeHref(a.actionHref) },
      campaignId: a.campaignId,
      productId: a.productId,
      updatedAt: a.updatedAt,
    })),
    counts: await countOpenAttention(ctx),
    pause: { pausedAt: pause.pausedAt, reason: pause.reason },
    previews,
    weekly,
    weeklyError,
  };
}
