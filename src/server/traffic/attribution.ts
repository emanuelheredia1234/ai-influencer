/**
 * Marketing credit for an order (REQUIREMENTS A5, A6, G3, F3). Rule `last-click-7d.v1`:
 *
 * - The credited click is the last eligible click on the order's session within the window
 *   (7 days, inclusive) before the paid time. Eligible = classified `human`; `test` clicks
 *   count only for test orders. Bots, previews and prefetches never count.
 * - First touch (the earliest eligible click, any age) is kept separately.
 * - A shared profile link earns profile credit only: account and campaign, never a creative.
 * - Each order is credited once (unique per order). A second call returns the stored row.
 * - Orders without a permitted link stay visible as `unlinked`, with the reason.
 */
import { and, asc, desc, eq, gte, inArray, lt } from 'drizzle-orm';
import { attributions, clicks, links, sessionClicks } from '@/db/schema';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { DAY } from '@/lib/time';
import { assertCanWrite, logActivity, requireRole, type Ctx } from '@/server/core';
import { readOrder, readOrders } from './external-reads';
import { periodBounds } from './period';
import { loadSessionForRef, parseSessionRef } from './sessions';

export const ATTRIBUTION_RULE = 'last-click-7d.v1';

type Row = typeof attributions.$inferSelect;
export type AttributionReason = Row['reasonCode'];
export type UnlinkedReason = Exclude<AttributionReason, 'last_click' | 'profile_click'>;

export interface Attribution extends Row {
  status: 'linked' | 'unlinked';
}

export interface CandidateClick {
  clickId: string;
  linkId: string;
  occurredAt: Date;
  classification: 'human' | 'bot' | 'preview' | 'prefetch' | 'test';
  linkKind: 'placement' | 'profile_shared' | 'test';
  campaignId: string | null;
  creativeId: string | null;
  presenterId: string | null;
  publicationId: string | null;
}

export type RuleDecision =
  | { status: 'linked'; reasonCode: 'last_click' | 'profile_click'; credited: CandidateClick; firstTouch: CandidateClick }
  | { status: 'unlinked'; reasonCode: 'no_eligible_click' | 'outside_window'; credited: null; firstTouch: CandidateClick | null };

/**
 * The rule itself, pure: given every click bound to the session, pick the credited click and
 * the first touch. Exported for the rule-matrix tests.
 */
export function applyLastClickRule(
  candidates: CandidateClick[],
  opts: { paidAt: Date; windowDays: number; includeTestClicks: boolean },
): RuleDecision {
  const paid = opts.paidAt.getTime();
  const windowStart = paid - opts.windowDays * DAY;
  const eligible = candidates
    .filter((c) => c.classification === 'human' || (opts.includeTestClicks && c.classification === 'test'))
    .filter((c) => c.occurredAt.getTime() <= paid)
    // Oldest first; equal times by id so the outcome never depends on row order.
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.clickId.localeCompare(b.clickId));
  const firstTouch = eligible[0] ?? null;
  const inWindow = eligible.filter((c) => c.occurredAt.getTime() >= windowStart);
  const credited = inWindow[inWindow.length - 1];
  if (!credited) return { status: 'unlinked', reasonCode: firstTouch ? 'outside_window' : 'no_eligible_click', credited: null, firstTouch };
  return {
    status: 'linked',
    reasonCode: credited.linkKind === 'profile_shared' ? 'profile_click' : 'last_click',
    credited,
    firstTouch: firstTouch!,
  };
}

const REASON_TEXT: Record<AttributionReason, string> = {
  last_click: 'Last eligible tracked click within the attribution window.',
  profile_click: 'Last eligible click came from a shared profile link: credited to the account and campaign, not to one video.',
  no_session: 'The order carries no visitor session, so no tracked link can be connected to it.',
  no_eligible_click: 'The session has no eligible tracked click (only direct visits, previews, bots or tests).',
  consent_declined: 'The visitor declined optional measurement, so the source stays unknown.',
  outside_window: 'The only eligible tracked clicks are older than the attribution window.',
};

function withStatus(row: Row): Attribution {
  return { ...row, status: row.creditKind === 'none' ? 'unlinked' : 'linked' };
}

export interface AttributeOrderInput {
  orderId: string;
  sessionRef: string | null;
  paidAt: Date;
  /** Count test clicks (default: the order's own test flag, i.e. a test-mode payment). */
  includeTestClicks?: boolean;
}

/**
 * Credit an order once. Idempotent: the first call stores the decision, later calls return it
 * unchanged (unique per order). May be called inside the caller's open `ctx.db`.
 */
export async function attributeOrder(ctx: Ctx, input: AttributeOrderInput): Promise<Attribution> {
  assertCanWrite(ctx);
  if (!input.orderId) throw new ValidationError('An order id is required.');
  if (!(input.paidAt instanceof Date) || Number.isNaN(input.paidAt.getTime())) throw new ValidationError('The paid time is required.');
  const settings = ctx.workspace.settings;
  const windowDays = settings.attributionWindowDays > 0 ? settings.attributionWindowDays : 7;
  const ruleVersion = settings.attributionRuleVersion || ATTRIBUTION_RULE;

  return ctx.db(async (tx) => {
    const mine = and(eq(attributions.orderId, input.orderId), eq(attributions.workspaceId, ctx.workspaceId));
    const [existing] = await tx.select().from(attributions).where(mine).limit(1);
    if (existing) return withStatus(existing);

    // Only an order of this workspace can be credited here: the unique key is the order id, so a
    // foreign id stored by mistake would block the owning workspace's own attribution.
    const order = await readOrder(tx, ctx.workspaceId, input.orderId);
    if (!order) throw new NotFoundError('Order');
    const includeTest = input.includeTestClicks ?? order.isTest;
    const parsed = parseSessionRef(input.sessionRef);
    const session = parsed ? await loadSessionForRef(tx, parsed, ctx.workspaceId) : null;

    let reasonCode: AttributionReason;
    let decision: RuleDecision | null = null;
    if (!session) reasonCode = 'no_session';
    else if (!session.attributionPermitted) reasonCode = 'consent_declined';
    else {
      const rows = await tx
        .select({
          clickId: clicks.id,
          linkId: clicks.linkId,
          occurredAt: clicks.occurredAt,
          classification: clicks.classification,
          linkKind: links.kind,
          campaignId: links.campaignId,
          creativeId: links.creativeId,
          presenterId: links.presenterId,
          publicationId: links.publicationId,
        })
        .from(sessionClicks)
        .innerJoin(clicks, and(eq(clicks.id, sessionClicks.clickId), eq(clicks.workspaceId, sessionClicks.workspaceId)))
        .innerJoin(links, and(eq(links.id, clicks.linkId), eq(links.workspaceId, clicks.workspaceId)))
        .where(and(eq(sessionClicks.sessionId, session.sessionId), eq(sessionClicks.workspaceId, ctx.workspaceId)));
      decision = applyLastClickRule(rows, { paidAt: input.paidAt, windowDays, includeTestClicks: includeTest });
      reasonCode = decision.reasonCode;
    }

    const credited = decision?.status === 'linked' ? decision.credited : null;
    const profile = credited?.linkKind === 'profile_shared';
    const values: typeof attributions.$inferInsert = {
      id: newId('attribution'),
      workspaceId: ctx.workspaceId,
      orderId: input.orderId,
      ruleVersion,
      creditKind: credited ? (profile ? 'profile' : 'creative') : 'none',
      label: credited ? 'observed' : 'unknown',
      linkId: credited?.linkId ?? null,
      clickId: credited?.clickId ?? null,
      campaignId: credited?.campaignId ?? null,
      creativeId: credited && !profile ? credited.creativeId : null,
      presenterId: credited && !profile ? credited.presenterId : null,
      publicationId: credited && !profile ? credited.publicationId : null,
      firstTouchLinkId: decision?.firstTouch?.linkId ?? null,
      firstTouchClickId: decision?.firstTouch?.clickId ?? null,
      // A page test compares paid conversion per exposed session, linked or not.
      experimentId: session?.attributionPermitted ? session.experimentId : null,
      variantVersionId: session?.attributionPermitted ? session.variantVersionId : null,
      reason: REASON_TEXT[reasonCode],
      reasonCode,
      createdAt: ctx.now(),
    };
    const [inserted] = await tx.insert(attributions).values(values).onConflictDoNothing({ target: attributions.orderId }).returning();
    if (!inserted) {
      const [stored] = await tx.select().from(attributions).where(mine).limit(1);
      if (!stored) throw new Error('The order was credited in another workspace.');
      return withStatus(stored);
    }
    await logActivity(ctx, {
      workflow: 'measurement',
      action: credited ? 'attribution.linked' : 'attribution.unlinked',
      subjectType: 'order',
      subjectId: input.orderId,
      summary: credited
        ? `Order ${order.number} credited to ${profile ? 'a shared profile link' : 'a tracked placement link'} (${ruleVersion}).`
        : `Order ${order.number} has no supported source link: ${REASON_TEXT[reasonCode]}`,
      detail: { ruleVersion, reasonCode, linkId: inserted.linkId, clickId: inserted.clickId, creditKind: inserted.creditKind },
      orderId: input.orderId,
      campaignId: inserted.campaignId,
    });
    return withStatus(inserted);
  });
}

export async function getAttribution(ctx: Ctx, orderId: string): Promise<Attribution | null> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(attributions)
      .where(and(eq(attributions.orderId, orderId), eq(attributions.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return row ? withStatus(row) : null;
}

export interface UnlinkedOrder {
  orderId: string;
  orderNumber: string | null;
  paidAt: Date | null;
  amountMinor: number | null;
  currency: string | null;
  reasonCode: UnlinkedReason;
  reason: string;
  attributedAt: Date;
}

/**
 * Paid orders the rule could not connect to a tracked link (REQUIREMENTS G3: unlinked orders
 * stay visible). `period` (YYYY-MM, workspace time zone) filters by paid time.
 */
export async function listUnlinkedOrders(ctx: Ctx, period?: string | null): Promise<UnlinkedOrder[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(attributions)
      .where(and(eq(attributions.workspaceId, ctx.workspaceId), eq(attributions.creditKind, 'none')))
      .orderBy(desc(attributions.createdAt), asc(attributions.id));
    const orderRows = await readOrders(
      tx,
      ctx.workspaceId,
      rows.map((r) => r.orderId),
    );
    const byId = new Map(orderRows.map((o) => [o.id, o]));
    const bounds = period ? periodBounds(period, ctx.workspace.settings.timezone) : null;
    return rows
      .map((row) => {
        const order = byId.get(row.orderId);
        return {
          orderId: row.orderId,
          orderNumber: order?.number ?? null,
          paidAt: order?.paidAt ?? null,
          amountMinor: order?.amountMinor ?? null,
          currency: order?.currency ?? null,
          reasonCode: row.reasonCode as UnlinkedReason,
          reason: row.reason,
          attributedAt: row.createdAt,
        };
      })
      .filter((row) => {
        if (!bounds) return true;
        const at = row.paidAt ?? row.attributedAt;
        return at.getTime() >= bounds.start.getTime() && at.getTime() < bounds.end.getTime();
      });
  });
}

/** Stored attributions, optionally for one campaign or a creation-time period (for measurement). */
export async function listAttributions(ctx: Ctx, filters: { campaignId?: string; orderIds?: string[]; since?: Date; until?: Date } = {}): Promise<Attribution[]> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) => {
    const conditions = [eq(attributions.workspaceId, ctx.workspaceId)];
    if (filters.campaignId) conditions.push(eq(attributions.campaignId, filters.campaignId));
    if (filters.orderIds) conditions.push(inArray(attributions.orderId, filters.orderIds.length > 0 ? filters.orderIds : ['']));
    if (filters.since) conditions.push(gte(attributions.createdAt, filters.since));
    if (filters.until) conditions.push(lt(attributions.createdAt, filters.until));
    return tx
      .select()
      .from(attributions)
      .where(and(...conditions))
      .orderBy(desc(attributions.createdAt));
  });
  return rows.map(withStatus);
}
