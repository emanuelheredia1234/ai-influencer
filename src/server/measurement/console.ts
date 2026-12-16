/**
 * Header numbers of the owner console (REQUIREMENTS Q2): paid orders linked (16 / 18), last
 * period's unused budget ($39) and offers on hold (1). The previous month's figure is kept apart
 * from the running figure of the current month; `budgetTile` says which one the header shows.
 */
import type { EvidenceLabel } from '@/db/types';
import { getBudgetSummary, requireRole, type Ctx } from '@/server/core';
import { orderFeedHealth, salesSummary } from '@/server/commerce';
import { linkedShare, type LinkedShare } from './calc';
import { readOffersOnHold } from './external-reads';
import { previousPeriod, resolvePeriod } from './month';

export interface UnusedBudget {
  period: string;
  amountMinor: number;
  currency: string;
  /** True when the period is still running (the figure can still change). */
  toDate: boolean;
}

export interface ConsoleTiles {
  period: string;
  /** Paid orders this month credited to a tracked link (null when sales are not observable). */
  linkedOrders: number | null;
  /** Paid orders this month (null when sales are not observable). */
  paidOrders: number | null;
  /** "16 of 18" and the share, for the tile hint. */
  linked: LinkedShare | null;
  salesEvidence: EvidenceLabel;
  /**
   * What was left uncommitted of the previous month (a closed period). Null when the previous
   * month had no budget: a running figure is never passed off as last period's. `toDate` is
   * always false here and kept for the shape.
   */
  unusedBudgetLastPeriod: UnusedBudget | null;
  /** The current month's uncommitted budget so far (`toDate: true`), or null without a budget. */
  unusedBudgetThisPeriod: UnusedBudget | null;
  /**
   * The budget tile for the console header: last period when it had a budget, otherwise this
   * month so far, with the label to show. Null when neither month has a budget.
   */
  budgetTile: (UnusedBudget & { label: string }) | null;
  /** Products whose live offer is on hold or has its price copy suppressed. */
  offersOnHold: number;
}

export async function consoleTiles(ctx: Ctx): Promise<ConsoleTiles> {
  requireRole(ctx, 'viewer');
  const period = await resolvePeriod(ctx, null);
  const feed = await orderFeedHealth(ctx);
  const sales = await salesSummary(ctx, { period });
  const observable = feed.status !== 'missing' || sales.byCurrency.some((f) => f.paidOrders > 0);
  const paid = sales.byCurrency.reduce((t, f) => t + f.paidOrders, 0);
  const linked = sales.byCurrency.reduce((t, f) => t + f.linkedOrders, 0);

  const previousBudget = await getBudgetSummary(ctx, previousPeriod(period));
  const currentBudget = await getBudgetSummary(ctx, period);
  const last: UnusedBudget | null = previousBudget
    ? {
        period: previousBudget.period,
        amountMinor: previousBudget.availableMinor,
        currency: previousBudget.currency,
        toDate: false,
      }
    : null;
  const current: UnusedBudget | null = currentBudget
    ? {
        period: currentBudget.period,
        amountMinor: currentBudget.availableMinor,
        currency: currentBudget.currency,
        toDate: true,
      }
    : null;
  const budgetTile = last ? { ...last, label: 'Unused budget last period' } : current ? { ...current, label: 'Uncommitted this month so far' } : null;
  const offers = await readOffersOnHold(ctx);

  return {
    period,
    linkedOrders: observable ? linked : null,
    paidOrders: observable ? paid : null,
    linked: observable && paid > 0 ? linkedShare(linked, paid) : null,
    salesEvidence: observable ? 'observed' : 'unknown',
    unusedBudgetLastPeriod: last,
    unusedBudgetThisPeriod: current,
    budgetTile,
    offersOnHold: offers.length,
  };
}
