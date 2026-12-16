/**
 * Ledger reports (REQUIREMENTS B4, M1, M5, L5, A2).
 *
 * `monthlyLedger` groups a month's postings by currency and kind and adds them up to
 * "after listed costs" (before taxes, labor and other unlisted costs). Different currencies
 * are never summed together. `salesSummary` counts the paid orders behind the numbers, for the
 * whole workspace or one campaign or creative. Unlinked orders stay in the totals.
 */
import { and, asc, eq, gte, lt } from 'drizzle-orm';
import { ledgerEntries, orders } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { ValidationError } from '@/lib/errors';
import { isPeriod } from '@/lib/time';
import { requireRole, type Ctx } from '@/server/core';
import { listAttributions, periodBounds } from '@/server/traffic';
import type { LedgerKind } from './ledger-post';
import { countsAsRevenue } from './shared';

export const LEDGER_LINES: { kind: LedgerKind; title: string }[] = [
  { kind: 'sale', title: 'Gross paid sales' },
  { kind: 'refund', title: 'Refunds' },
  { kind: 'processing_fee', title: 'Processing fees' },
  { kind: 'commission', title: 'Approved commission' },
  { kind: 'commission_reversal', title: 'Commission reversals' },
  { kind: 'dispute', title: 'Lost disputes' },
  { kind: 'dispute_reversal', title: 'Dispute reversals' },
  { kind: 'production', title: 'Production' },
  { kind: 'shared_tools', title: 'Shared operating tools' },
  { kind: 'ad_spend', title: 'Ad spend' },
  { kind: 'adjustment', title: 'Adjustments' },
];

export interface LedgerLine {
  kind: LedgerKind;
  title: string;
  amountMinor: number;
  entries: number;
  /** Weakest evidence among the entries: modeled beats self-reported beats observed. */
  label: EvidenceLabel;
}

export interface CurrencyLedger {
  currency: string;
  lines: LedgerLine[];
  /** Sum of every line: contribution after listed costs. */
  afterListedCostsMinor: number;
  label: EvidenceLabel;
}

export interface MonthlyLedger {
  period: string;
  /** One block per currency; empty when the month has no postings. */
  currencies: CurrencyLedger[];
  /** Postings of test-mode orders left out of the figures (no money moved). */
  testEntries: number;
  note: string;
}

function weakest(labels: EvidenceLabel[]): EvidenceLabel {
  if (labels.includes('unknown')) return 'unknown';
  if (labels.includes('modeled')) return 'modeled';
  if (labels.includes('self_reported')) return 'self_reported';
  return 'observed';
}

/** The month's ledger, grouped by currency and kind. */
export async function monthlyLedger(ctx: Ctx, period: string): Promise<MonthlyLedger> {
  requireRole(ctx, 'viewer');
  if (!isPeriod(period)) throw new ValidationError('A period looks like 2026-12.');
  const joined = await ctx.db((tx) =>
    tx
      .select({ entry: ledgerEntries, order: { isTest: orders.isTest, isDemo: orders.isDemo } })
      .from(ledgerEntries)
      .leftJoin(orders, and(eq(orders.id, ledgerEntries.orderId), eq(orders.workspaceId, ledgerEntries.workspaceId)))
      .where(and(eq(ledgerEntries.workspaceId, ctx.workspaceId), eq(ledgerEntries.period, period)))
      .orderBy(asc(ledgerEntries.occurredAt)),
  );
  // Postings of test-mode orders stay in the table (and in the order's trace) but are not money.
  const testEntries = joined.filter((r) => r.order !== null && !countsAsRevenue(r.order)).length;
  const rows = joined.filter((r) => r.order === null || countsAsRevenue(r.order)).map((r) => r.entry);
  const byCurrency = new Map<string, typeof rows>();
  for (const row of rows) byCurrency.set(row.currency, [...(byCurrency.get(row.currency) ?? []), row]);
  const home = ctx.workspace.settings.currency.toUpperCase();
  const currencies = [...byCurrency.entries()]
    .sort(([a], [b]) => (a === home ? -1 : b === home ? 1 : a.localeCompare(b)))
    .map(([currency, entries]): CurrencyLedger => {
      const lines = LEDGER_LINES.map(({ kind, title }) => {
        const of = entries.filter((e) => e.kind === kind);
        return {
          kind,
          title,
          amountMinor: of.reduce((t, e) => t + e.amountMinor, 0),
          entries: of.length,
          label: weakest(of.map((e) => e.label)),
        };
      }).filter((line) => line.entries > 0);
      return {
        currency,
        lines,
        afterListedCostsMinor: entries.reduce((t, e) => t + e.amountMinor, 0),
        label: weakest(entries.map((e) => e.label)),
      };
    });
  return {
    period,
    currencies,
    testEntries,
    note: 'After listed costs: before taxes, labor and other unlisted costs.' + (testEntries > 0 ? ' Test-mode payments are left out.' : ''),
  };
}

export interface SalesFigures {
  currency: string;
  paidOrders: number;
  grossMinor: number;
  refundedMinor: number;
  feesMinor: number;
  fullRefunds: number;
  /** Paid orders credited to a tracked link (creative or profile). */
  linkedOrders: number;
  evidence: {
    paidOrders: EvidenceLabel;
    grossMinor: EvidenceLabel;
    refundedMinor: EvidenceLabel;
    feesMinor: EvidenceLabel;
    fullRefunds: EvidenceLabel;
    linkedOrders: EvidenceLabel;
  };
}

export interface SalesSummary extends SalesFigures {
  period: string;
  /** Test-mode payments of the month left out of every figure (no money moved). */
  testOrders: number;
  /** Every currency with paid orders (the top-level figures are the workspace currency's). */
  byCurrency: SalesFigures[];
}

/**
 * Paid orders of a month (by paid time, workspace time zone), optionally only those credited
 * to one campaign or creative. Refunds are those of the same orders, whenever they happened.
 */
export async function salesSummary(ctx: Ctx, input: { period: string; campaignId?: string | null; creativeId?: string | null }): Promise<SalesSummary> {
  requireRole(ctx, 'viewer');
  if (!isPeriod(input.period)) throw new ValidationError('A period looks like 2026-12.');
  const { start, end } = periodBounds(input.period, ctx.workspace.settings.timezone);
  const paid = await ctx.db((tx) =>
    tx
      .select()
      .from(orders)
      .where(and(eq(orders.workspaceId, ctx.workspaceId), eq(orders.status, 'paid'), gte(orders.paidAt, start), lt(orders.paidAt, end))),
  );
  const attributions = paid.length > 0 ? await listAttributions(ctx, { orderIds: paid.map((o) => o.id) }) : [];
  const byOrder = new Map(attributions.map((a) => [a.orderId, a]));
  // Test-mode payments outside the sample workspace are not sales (see countsAsRevenue).
  const credited = paid.filter((o) => {
    const a = byOrder.get(o.id);
    if (input.campaignId && a?.campaignId !== input.campaignId) return false;
    if (input.creativeId && a?.creativeId !== input.creativeId) return false;
    return true;
  });
  const testOrders = credited.filter((o) => !countsAsRevenue(o)).length;
  const selected = credited.filter((o) => countsAsRevenue(o));
  const home = ctx.workspace.settings.currency.toUpperCase();
  const currencies = [...new Set([home, ...selected.map((o) => o.currency)])];
  const figures = currencies.map((currency): SalesFigures => {
    const of = selected.filter((o) => o.currency === currency);
    const modeledFee = of.some((o) => o.feeMinor === null || o.feeLabel === 'modeled');
    return {
      currency,
      paidOrders: of.length,
      grossMinor: of.reduce((t, o) => t + o.amountMinor, 0),
      refundedMinor: of.reduce((t, o) => t + o.refundedMinor, 0),
      feesMinor: of.reduce((t, o) => t + (o.feeMinor ?? Math.min(ctx.workspace.settings.assumedFeeMinorPerOrder, o.amountMinor)), 0),
      fullRefunds: of.filter((o) => o.refundedMinor >= o.amountMinor).length,
      linkedOrders: of.filter((o) => {
        const a = byOrder.get(o.id);
        return a !== undefined && a.creditKind !== 'none';
      }).length,
      evidence: {
        paidOrders: 'observed',
        grossMinor: 'observed',
        refundedMinor: 'observed',
        feesMinor: modeledFee ? 'modeled' : 'observed',
        fullRefunds: 'observed',
        linkedOrders: 'observed',
      },
    };
  });
  const main = figures.find((f) => f.currency === home)!;
  return { ...main, period: input.period, testOrders, byCurrency: figures.filter((f) => f.paidOrders > 0 || f.currency === home) };
}
