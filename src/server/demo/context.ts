/**
 * What every seeding step receives: the sample owner's context on the demo clock, the clock,
 * and a way to run the workspace's due jobs at the clock's time.
 */
import { runPendingJobs, type Ctx, type WorkspaceRow } from '@/server/core';
import type { DemoClock } from './clock';

export interface Seed {
  ctx: Ctx;
  clock: DemoClock;
  workspace: WorkspaceRow;
  ownerId: string;
  /** Run every job of the demo workspace that is due at the clock's time. */
  drain(): Promise<number>;
  /** Move the clock to `date` (never backwards) and run what became due. */
  moveTo(date: Date): Promise<void>;
}

export function seedContext(input: { ctx: Ctx; clock: DemoClock; workspace: WorkspaceRow; ownerId: string }): Seed {
  const drain = async () => {
    let total = 0;
    // Jobs queue follow-up jobs (render → quality check); run until nothing more is due.
    for (let round = 0; round < 20; round++) {
      const ran = await runPendingJobs({ now: input.clock.now, workspaceId: input.ctx.workspaceId, max: 500 });
      total += ran;
      if (ran === 0) break;
    }
    return total;
  };
  return {
    ...input,
    drain,
    async moveTo(date: Date) {
      input.clock.set(date);
      await drain();
    },
  };
}
