import { cache } from 'react';
import { countOpenAttention, getPauseState, listMemberships, type Membership } from '@/server/core';
import { getPageCtx } from '../_lib/ctx';

export interface ShellData {
  memberships: Membership[];
  pause: { pausedAt: Date | null; reason: string | null };
  /** Open HELD plus REVIEW items: what the badge on Home counts. */
  attentionCount: number;
}

/**
 * What the console frame shows around every page. One lookup per request (React `cache()`),
 * read fresh on each one: a pause or a new hold shows up on the next navigation.
 */
export const getShellData: () => Promise<ShellData> = cache(async () => {
  const ctx = await getPageCtx();
  // One after another: each opens its own short transaction.
  const memberships = ctx.actor.id ? await listMemberships(ctx.actor.id) : [];
  const pause = await getPauseState(ctx);
  const attention = await countOpenAttention(ctx);
  return {
    memberships,
    pause: { pausedAt: pause.pausedAt, reason: pause.reason },
    attentionCount: attention.held + attention.review,
  };
});
