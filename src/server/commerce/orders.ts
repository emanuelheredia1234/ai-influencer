/**
 * Order reads: the owner's list and detail, the event history ("Inspect event history",
 * REQUIREMENTS T1) and the buyer's public confirmation page.
 *
 * The customer's email is personal data: these functions return it masked, never in full.
 */
import { and, asc, desc, eq, gte, ilike, inArray, lt, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { withSystem } from '@/db/client';
import { deliveries, disputes, entitlements, ledgerEntries, orders, paymentEvents, refunds, workspaces } from '@/db/schema';
import type { EvidenceLabel } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { formatMoney } from '@/lib/money';
import { isPeriod } from '@/lib/time';
import { listActivity, requireRole, resolveWorkspaceSettings, systemCtx, type ActivityEntry, type Ctx } from '@/server/core';
import { getAttribution, listAttributions, periodBounds, type Attribution } from '@/server/traffic';
import { readLinkCodes, readProduct, readProductNames } from './external-reads';
import { reconcileOrder } from './reconcile';
import { TEST_PAYMENT_WITHHELD_MESSAGE, maskCustomerEmail, withholdsTestDelivery, type Order, type OrderStatus } from './shared';

export type OrderView = Omit<Order, 'customerEmail' | 'publicToken' | 'intentKey'> & {
  /** Masked, e.g. `j•••@e•••.com`; null when unknown. */
  customerEmailMasked: string | null;
};

function view(order: Order): OrderView {
  const { customerEmail, publicToken: _token, intentKey: _intent, ...rest } = order;
  return { ...rest, customerEmailMasked: maskCustomerEmail(customerEmail) };
}

export interface OrderSource {
  status: 'linked' | 'unlinked' | 'pending';
  creditKind: 'creative' | 'profile' | 'none' | null;
  linkId: string | null;
  linkCode: string | null;
  reason: string | null;
  label: EvidenceLabel;
}

export interface OrderListRow extends OrderView {
  productName: string | null;
  source: OrderSource;
}

export const orderFiltersSchema = z.object({
  status: z.enum(['pending', 'awaiting_payment', 'paid', 'failed', 'expired', 'cancelled']).optional(),
  source: z.enum(['linked', 'unlinked']).optional(),
  period: z.string().refine(isPeriod, 'A period looks like 2026-12.').optional(),
  q: z.string().trim().max(40).optional(),
  refunded: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).default(50),
  offset: z.number().int().min(0).max(100_000).default(0),
});

export type OrderFilters = z.input<typeof orderFiltersSchema>;

function sourceOf(attribution: Attribution | undefined, codes: Map<string, string>, order: Order): OrderSource {
  if (!attribution) {
    return {
      status: order.status === 'paid' ? 'pending' : 'pending',
      creditKind: null,
      linkId: null,
      linkCode: null,
      reason: order.status === 'paid' ? 'Attribution has not been decided yet.' : null,
      label: 'unknown',
    };
  }
  return {
    status: attribution.status,
    creditKind: attribution.creditKind,
    linkId: attribution.linkId,
    linkCode: attribution.linkId ? (codes.get(attribution.linkId) ?? null) : null,
    reason: attribution.reason,
    label: attribution.label,
  };
}

/** Orders of this workspace, newest first, with their source. Unlinked orders are included. */
export async function listOrders(ctx: Ctx, filters: OrderFilters = {}): Promise<OrderListRow[]> {
  requireRole(ctx, 'viewer');
  const f = orderFiltersSchema.parse(filters);
  const conditions: SQL[] = [eq(orders.workspaceId, ctx.workspaceId)];
  if (f.status) conditions.push(eq(orders.status, f.status));
  if (f.period) {
    const { start, end } = periodBounds(f.period, ctx.workspace.settings.timezone);
    conditions.push(
      or(and(gte(orders.paidAt, start), lt(orders.paidAt, end)), and(gte(orders.createdAt, start), lt(orders.createdAt, end)))!,
    );
  }
  if (f.q) conditions.push(ilike(orders.number, `%${f.q.replace(/[%_\\]/g, '')}%`));
  if (f.refunded) conditions.push(gte(orders.refundedMinor, 1));
  // Source filters need the attribution, which lives in traffic: filter after the join.
  const wantSource = f.source;
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(orders)
      .where(and(...conditions))
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(wantSource ? 2000 : f.limit)
      .offset(wantSource ? 0 : f.offset),
  );
  const attributions = rows.length > 0 ? await listAttributions(ctx, { orderIds: rows.map((r) => r.id) }) : [];
  const byOrder = new Map(attributions.map((a) => [a.orderId, a]));
  const { names, codes } = await ctx.db(async (tx) => {
    const products = await readProductNames(tx, ctx.workspaceId, [...new Set(rows.map((r) => r.productId))]);
    const linkIds = [...new Set(attributions.map((a) => a.linkId).filter((id): id is string => Boolean(id)))];
    const links = await readLinkCodes(tx, ctx.workspaceId, linkIds);
    return { names: new Map(products.map((p) => [p.id, p.name])), codes: new Map(links.map((l) => [l.id, l.code])) };
  });
  let list = rows.map((order) => ({
    ...view(order),
    productName: names.get(order.productId) ?? null,
    source: sourceOf(byOrder.get(order.id), codes, order),
  }));
  if (wantSource) list = list.filter((row) => row.source.status === wantSource).slice(f.offset, f.offset + f.limit);
  return list;
}

export interface OrderDetail {
  order: OrderView;
  productName: string | null;
  source: OrderSource;
  entitlement: typeof entitlements.$inferSelect | null;
  deliveries: Omit<typeof deliveries.$inferSelect, 'tokenHash'>[];
  refunds: (typeof refunds.$inferSelect)[];
  disputes: (typeof disputes.$inferSelect)[];
  events: { id: string; providerEventId: string; type: string; status: string; deliveries: number; receivedAt: Date; processedAt: Date | null; error: string | null }[];
  ledger: (typeof ledgerEntries.$inferSelect)[];
  /** Net of succeeded refunds, before fees. */
  netMinor: number;
}

/** One order with everything recorded about it. */
export async function getOrder(ctx: Ctx, orderId: string): Promise<OrderDetail | null> {
  requireRole(ctx, 'viewer');
  const loaded = await ctx.db(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!order) return null;
    const ws = ctx.workspaceId;
    const [entitlement] = await tx.select().from(entitlements).where(and(eq(entitlements.workspaceId, ws), eq(entitlements.orderId, order.id))).limit(1);
    const deliveryRows = await tx.select().from(deliveries).where(and(eq(deliveries.workspaceId, ws), eq(deliveries.orderId, order.id))).orderBy(asc(deliveries.issuedAt));
    const refundRows = await tx.select().from(refunds).where(and(eq(refunds.workspaceId, ws), eq(refunds.orderId, order.id))).orderBy(asc(refunds.createdAt));
    const disputeRows = await tx.select().from(disputes).where(and(eq(disputes.workspaceId, ws), eq(disputes.orderId, order.id))).orderBy(asc(disputes.createdAt));
    const eventRows = await tx
      .select()
      .from(paymentEvents)
      .where(and(eq(paymentEvents.workspaceId, ws), eq(paymentEvents.orderId, order.id)))
      .orderBy(asc(paymentEvents.receivedAt));
    const ledgerRows = await tx
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.workspaceId, ws), eq(ledgerEntries.orderId, order.id)))
      .orderBy(asc(ledgerEntries.occurredAt), asc(ledgerEntries.createdAt));
    const product = await readProduct(tx, ws, order.productId);
    return { order, entitlement: entitlement ?? null, deliveryRows, refundRows, disputeRows, eventRows, ledgerRows, product };
  });
  if (!loaded) return null;
  const attribution = await getAttribution(ctx, orderId);
  const codes = attribution?.linkId
    ? new Map((await ctx.db((tx) => readLinkCodes(tx, ctx.workspaceId, [attribution.linkId!]))).map((l) => [l.id, l.code]))
    : new Map<string, string>();
  return {
    order: view(loaded.order),
    productName: loaded.product?.name ?? null,
    source: sourceOf(attribution ?? undefined, codes, loaded.order),
    entitlement: loaded.entitlement,
    deliveries: loaded.deliveryRows.map(({ tokenHash: _hash, ...rest }) => rest),
    refunds: loaded.refundRows,
    disputes: loaded.disputeRows,
    events: loaded.eventRows.map((e) => ({
      id: e.id,
      providerEventId: e.providerEventId,
      type: e.type,
      status: e.status,
      deliveries: e.deliveries,
      receivedAt: e.receivedAt,
      processedAt: e.processedAt,
      error: e.error,
    })),
    ledger: loaded.ledgerRows,
    netMinor: loaded.order.status === 'paid' ? loaded.order.amountMinor - loaded.order.refundedMinor : 0,
  };
}

/* ───────────── event history ───────────── */

export type TraceKind = 'activity' | 'payment_event' | 'entitlement' | 'delivery' | 'refund' | 'dispute' | 'attribution' | 'ledger';

export interface TraceEntry {
  at: Date;
  kind: TraceKind;
  /** Dotted action for activity entries, else the record kind. */
  action: string;
  title: string;
  detail: string | null;
  /** Id of the record this entry stands for. */
  refId: string;
}

const KIND_ORDER: Record<TraceKind, number> = {
  payment_event: 0,
  activity: 1,
  entitlement: 2,
  delivery: 3,
  refund: 4,
  dispute: 5,
  ledger: 6,
  attribution: 7,
};

/**
 * Everything that happened to one order, oldest first: activity entries written with the order
 * id plus the rows themselves (provider events with their delivery counts, entitlement,
 * deliveries, refunds, disputes, attribution and ledger entries).
 */
export async function getOrderTrace(ctx: Ctx, orderId: string): Promise<TraceEntry[]> {
  const detail = await getOrder(ctx, orderId);
  if (!detail) throw new NotFoundError('Order');
  const activity: ActivityEntry[] = await listActivity(ctx, { orderId, limit: 500 });
  const attribution = await getAttribution(ctx, orderId);
  const { order } = detail;
  const money = (minor: number) => formatMoney(minor, order.currency);
  const entries: TraceEntry[] = [];

  for (const a of activity) {
    entries.push({ at: a.createdAt, kind: 'activity', action: a.action, title: a.summary, detail: a.actorType === 'user' ? 'By a member' : `By ${a.actorType}`, refId: a.id });
  }
  for (const e of detail.events) {
    entries.push({
      at: e.receivedAt,
      kind: 'payment_event',
      action: e.type,
      title: `Provider event ${e.type} received${e.deliveries > 1 ? ` ${e.deliveries} times (duplicates counted, applied once)` : ''}`,
      detail: `${e.providerEventId} · ${e.status}${e.error ? ` · ${e.error}` : ''}`,
      refId: e.id,
    });
  }
  if (detail.entitlement) {
    entries.push({
      at: detail.entitlement.createdAt,
      kind: 'entitlement',
      action: `entitlement.${detail.entitlement.status}`,
      title: `Entitlement ${detail.entitlement.status} for offer version ${detail.entitlement.offerVersionId}`,
      detail: detail.entitlement.assetId ? 'Private file attached' : 'No file attached yet',
      refId: detail.entitlement.id,
    });
  }
  for (const d of detail.deliveries) {
    entries.push({
      at: d.issuedAt,
      kind: 'delivery',
      action: `delivery.${d.kind}`,
      title: `${d.kind === 'initial' ? 'Initial delivery' : 'Reissued delivery'} (${d.channel.replace('_', ' ')})`,
      detail: `Link valid until ${d.expiresAt.toISOString()} · downloaded ${d.downloadCount} time${d.downloadCount === 1 ? '' : 's'}`,
      refId: d.id,
    });
  }
  for (const r of detail.refunds) {
    entries.push({
      at: r.providerCreatedAt ?? r.createdAt,
      kind: 'refund',
      action: `refund.${r.status}`,
      title: `Refund ${r.providerRefundId}: ${money(r.amountMinor)} (${r.status})`,
      detail: r.reason,
      refId: r.id,
    });
  }
  for (const d of detail.disputes) {
    entries.push({
      at: d.openedAt ?? d.createdAt,
      kind: 'dispute',
      action: `dispute.${d.status}`,
      title: `Dispute ${d.providerDisputeId}: ${money(d.amountMinor)} (${d.status})`,
      detail: d.reason,
      refId: d.id,
    });
  }
  if (attribution) {
    entries.push({
      at: attribution.createdAt,
      kind: 'attribution',
      action: attribution.status === 'linked' ? 'attribution.linked' : 'attribution.unlinked',
      title:
        attribution.status === 'linked'
          ? `Credited to link ${detail.source.linkCode ?? attribution.linkId} (${attribution.ruleVersion})`
          : `Source unknown: ${attribution.reason}`,
      detail: `${attribution.label} · ${attribution.reasonCode}`,
      refId: attribution.id,
    });
  }
  for (const l of detail.ledger) {
    entries.push({
      at: l.createdAt,
      kind: 'ledger',
      action: `ledger.${l.kind}`,
      title: `Ledger: ${l.memo} ${formatMoney(l.amountMinor, l.currency, { sign: 'always' })}`,
      detail: `${l.kind} · ${l.label} · ${l.period}`,
      refId: l.id,
    });
  }
  return entries.sort((a, b) => a.at.getTime() - b.at.getTime() || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

/* ───────────── buyer's confirmation page ───────────── */

export interface PublicOrderView {
  number: string;
  status: OrderStatus;
  productName: string;
  amountMinor: number;
  currency: string;
  refundedMinor: number;
  paidAt: Date | null;
  createdAt: Date;
  /** True when access is granted and a file can be downloaded. */
  canDownload: boolean;
  fileMissing: boolean;
  /** Why the file is not delivered for a test-mode payment (see withholdsTestDelivery), or null. */
  withheldReason: string | null;
  /** Where to retry a payment that has not completed (the provider's page), when still open. */
  retryUrl: string | null;
  isTest: boolean;
  workspace: { name: string; isDemo: boolean; timezone: string };
}

/**
 * The buyer's view of an order by its confirmation token. With `refresh`, an unpaid order is
 * reconciled with the provider first: a buyer who returns before the webhook still sees the
 * truth, and refreshing changes nothing once it is paid.
 */
export async function getPublicOrder(token: string, opts: { refresh?: boolean; now?: () => Date } = {}): Promise<PublicOrderView | null> {
  if (!/^[a-z2-7]{32}$/.test(token)) return null;
  const find = () =>
    withSystem(async (tx) => {
      const [row] = await tx
        .select({ order: orders, ws: { name: workspaces.name, isDemo: workspaces.isDemo, settings: workspaces.settings } })
        .from(orders)
        .innerJoin(workspaces, eq(workspaces.id, orders.workspaceId))
        .where(eq(orders.publicToken, token))
        .limit(1);
      return row ?? null;
    });
  let row = await find();
  if (!row) return null;
  if (opts.refresh && row.order.status !== 'paid' && row.order.providerSessionId) {
    try {
      const ctx = await systemCtx(row.order.workspaceId, { actorName: 'Order page', ...(opts.now ? { now: opts.now } : {}) });
      await reconcileOrder(ctx, row.order.id);
      row = (await find()) ?? row;
    } catch (error) {
      console.warn('[commerce] order page refresh failed:', error instanceof Error ? error.name : 'error');
    }
  }
  const { order } = row;
  const ctx = await systemCtx(order.workspaceId, { actorName: 'Order page', ...(opts.now ? { now: opts.now } : {}) });
  const extra = await ctx.db(async (tx) => {
    const product = await readProduct(tx, ctx.workspaceId, order.productId);
    const [entitlement] = await tx
      .select()
      .from(entitlements)
      .where(and(eq(entitlements.workspaceId, ctx.workspaceId), eq(entitlements.orderId, order.id), inArray(entitlements.status, ['active'])))
      .limit(1);
    return { product, entitlement: entitlement ?? null };
  });
  const fileId = extra.entitlement?.assetId ?? extra.product?.deliverableAssetId ?? null;
  const open = order.status === 'awaiting_payment' || order.status === 'failed';
  const withheld = order.status === 'paid' && withholdsTestDelivery(order, row.ws);
  const notExpired = !order.checkoutExpiresAt || order.checkoutExpiresAt.getTime() > ctx.now().getTime();
  return {
    number: order.number,
    status: order.status,
    productName: extra.product?.name ?? 'Your purchase',
    amountMinor: order.amountMinor,
    currency: order.currency,
    refundedMinor: order.refundedMinor,
    paidAt: order.paidAt,
    createdAt: order.createdAt,
    canDownload: order.status === 'paid' && !withheld && Boolean(extra.entitlement) && Boolean(fileId),
    fileMissing: order.status === 'paid' && !withheld && !fileId,
    withheldReason: withheld ? TEST_PAYMENT_WITHHELD_MESSAGE : null,
    retryUrl: open && notExpired ? order.checkoutUrl : null,
    isTest: order.isTest,
    workspace: { name: row.ws.name, isDemo: row.ws.isDemo, timezone: resolveWorkspaceSettings(row.ws.settings).timezone },
  };
}

/** Validate an order id from a URL. */
export function parseOrderId(value: string): string {
  if (!/^ord_[a-z2-7]{16}$/.test(value)) throw new ValidationError('That is not an order id.');
  return value;
}

/** Products of this workspace (id and name), for the seller report form. */
export async function listCommerceProducts(ctx: Ctx): Promise<{ id: string; name: string }[]> {
  requireRole(ctx, 'viewer');
  return ctx.db((tx) => readProductNames(tx, ctx.workspaceId));
}
