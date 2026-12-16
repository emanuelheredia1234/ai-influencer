/**
 * Entitlements and deliveries (REQUIREMENTS O4, O6, F3, F6).
 *
 * - A paid order holds one entitlement per offer version; every download link is a delivery
 *   row of that entitlement (`initial` once, then `reissue`), never a new sale.
 * - A download link is short-lived (TTL from settings), signed for one delivery and one
 *   workspace, and stored only as a hash. `/d/<token>` reads the private file with an elevated
 *   system context, and only after the entitlement has been verified.
 * - Another workspace, an unknown order or an invalid token is denied, no link is issued, and
 *   the access decision is logged.
 * - Fulfilment never depends on analytics consent: nothing here reads consent.
 */
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { withSystem } from '@/db/client';
import { deliveries, entitlements, orders } from '@/db/schema';
import { hashToken, verifyPayload } from '@/lib/crypto';
import { BlockedError, ForbiddenError, NotFoundError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { MINUTE, formatDateTime } from '@/lib/time';
import {
  authorizeAsset,
  enqueueJob,
  hasRole,
  logAccess,
  logActivity,
  readAsset,
  requireRole,
  systemCtx,
  type Ctx,
} from '@/server/core';
import { sendEmail } from '@/server/providers/email';
import { readProduct } from './external-reads';
import { DOWNLOAD_PURPOSE, downloadTokenOf } from './reconcile';
import { TEST_PAYMENT_WITHHELD_MESSAGE, baseUrlOf, withholdsTestDelivery, type Order } from './shared';

export type Delivery = typeof deliveries.$inferSelect;
export type Entitlement = typeof entitlements.$inferSelect;
type Channel = Delivery['channel'];

/** A delivery with at least this long left is reused instead of issuing a new one. */
const REUSE_MARGIN_MS = 5 * MINUTE;

export interface IssuedLink {
  deliveryId: string;
  url: string;
  token: string;
  expiresAt: Date;
  /** True when an unexpired delivery was handed out again. */
  reused: boolean;
}

function ttlMs(ctx: Ctx): number {
  return Math.max(1, ctx.workspace.settings.downloadLinkTtlMinutes || 60) * MINUTE;
}

async function denied(ctx: Ctx | null, resourceId: string, reason: string, action = 'download_link'): Promise<void> {
  await logAccess(
    {
      workspaceId: ctx?.workspaceId ?? null,
      actorType: ctx?.actor.type ?? 'public',
      actorId: ctx?.actor.id ?? null,
      resourceType: 'order',
      resourceId,
      action,
      decision: 'deny',
      reason,
    },
    ctx ? { now: ctx.now() } : {},
  );
}

/** Paid order and active entitlement of this workspace, or a business stop. */
async function entitlementOf(ctx: Ctx, orderId: string): Promise<{ order: Order; entitlement: Entitlement }> {
  return ctx.db(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!order) throw new NotFoundError('Order');
    if (order.status !== 'paid') throw new BlockedError('not_paid', `Order ${order.number} is not paid, so there is nothing to deliver yet.`);
    if (withholdsTestDelivery(order, ctx.workspace)) throw new BlockedError('test_payment', TEST_PAYMENT_WITHHELD_MESSAGE);
    const [entitlement] = await tx
      .select()
      .from(entitlements)
      .where(and(eq(entitlements.workspaceId, ctx.workspaceId), eq(entitlements.orderId, order.id), eq(entitlements.offerVersionId, order.offerVersionId)))
      .limit(1);
    if (!entitlement || entitlement.status !== 'active') {
      throw new BlockedError('no_entitlement', `Order ${order.number} has no active access to deliver.`);
    }
    return { order, entitlement };
  });
}

/** The file an entitlement delivers: the one pinned at payment, else the product's current file. */
async function deliverableOf(ctx: Ctx, order: Order, entitlement: Entitlement): Promise<string | null> {
  if (entitlement.assetId) return entitlement.assetId;
  const product = await ctx.db((tx) => readProduct(tx, ctx.workspaceId, order.productId));
  return product?.deliverableAssetId ?? null;
}

async function issueFor(ctx: Ctx, order: Order, entitlement: Entitlement, channel: Channel, base: string): Promise<IssuedLink> {
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const [latest] = await tx
      .select()
      .from(deliveries)
      .where(
        and(
          eq(deliveries.workspaceId, ctx.workspaceId),
          eq(deliveries.entitlementId, entitlement.id),
          gt(deliveries.expiresAt, new Date(now.getTime() + REUSE_MARGIN_MS)),
        ),
      )
      .orderBy(desc(deliveries.expiresAt))
      .limit(1);
    if (latest) {
      const token = downloadTokenOf(latest);
      return { deliveryId: latest.id, url: `${base}/d/${token}`, token, expiresAt: latest.expiresAt, reused: true };
    }
    const id = newId('delivery');
    const expiresAt = new Date(now.getTime() + ttlMs(ctx));
    const token = downloadTokenOf({ id, workspaceId: ctx.workspaceId, expiresAt });
    await tx.insert(deliveries).values({
      id,
      workspaceId: ctx.workspaceId,
      entitlementId: entitlement.id,
      orderId: order.id,
      kind: 'reissue',
      channel,
      tokenHash: hashToken(token),
      expiresAt,
      issuedBy: ctx.actor.id ?? ctx.actor.type,
      issuedAt: now,
    });
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'delivery.link_issued',
      summary: `New download link for order ${order.number}, valid until ${formatDateTime(expiresAt, ctx.workspace.settings.timezone)} (no new sale).`,
      subjectType: 'delivery',
      subjectId: id,
      orderId: order.id,
      productId: order.productId,
      detail: { kind: 'reissue', channel },
    });
    return { deliveryId: id, url: `${base}/d/${token}`, token, expiresAt, reused: false };
  });
}

/**
 * Issue (or hand out again) a short-lived download link for a paid order. Members of the
 * order's workspace and system work only; a request from another workspace is denied, logged
 * and refused (F6). Must be called outside any database scope.
 */
export async function issueDownloadLink(ctx: Ctx, orderId: string, opts: { baseUrl?: string | null; channel?: Channel } = {}): Promise<IssuedLink> {
  const found = await withSystem((tx) =>
    tx.select({ id: orders.id, workspaceId: orders.workspaceId }).from(orders).where(eq(orders.id, orderId)).limit(1),
  );
  const owner = found[0];
  if (!owner) {
    await denied(ctx, orderId.slice(0, 64), 'not_found');
    throw new NotFoundError('Order');
  }
  if (owner.workspaceId !== ctx.workspaceId) {
    await denied(ctx, owner.id, 'cross_workspace');
    throw new ForbiddenError('That order belongs to another workspace. No download link was issued.');
  }
  if (!hasRole(ctx, 'viewer')) {
    await denied(ctx, owner.id, 'no_role');
    throw new ForbiddenError('You do not have access to this order.');
  }
  const { order, entitlement } = await entitlementOf(ctx, orderId);
  const assetId = await deliverableOf(ctx, order, entitlement);
  if (!assetId) throw new BlockedError('file_missing', 'The product has no file attached yet, so no download link can be issued.');
  // Same check the download makes; denies and logs a file of another workspace.
  await authorizeAsset(ctx, assetId, { purpose: 'download_link' });
  const issued = await issueFor(ctx, order, entitlement, opts.channel ?? (ctx.actor.type === 'user' ? 'owner_reissue' : 'confirmation_page'), baseUrlOf(opts.baseUrl));
  await logAccess(
    {
      workspaceId: ctx.workspaceId,
      actorType: ctx.actor.type,
      actorId: ctx.actor.id,
      resourceType: 'order',
      resourceId: order.id,
      action: 'download_link',
      decision: 'allow',
      reason: issued.reused ? 'entitled_reused_link' : 'entitled',
    },
    { now: ctx.now() },
  );
  return issued;
}

/** The order a public confirmation token stands for (cross-workspace lookup), or null. */
export async function findOrderByPublicToken(token: string): Promise<{ id: string; workspaceId: string } | null> {
  if (!/^[a-z2-7]{32}$/.test(token)) return null;
  const rows = await withSystem((tx) =>
    tx.select({ id: orders.id, workspaceId: orders.workspaceId }).from(orders).where(eq(orders.publicToken, token)).limit(1),
  );
  return rows[0] ?? null;
}

/**
 * The buyer's "Download" button on `/order/<token>`: the confirmation token proves the order;
 * the link is issued by the studio on the buyer's behalf. Invalid tokens are logged and refused.
 */
export async function issueBuyerDownloadLink(publicToken: string, opts: { baseUrl?: string | null; now?: () => Date } = {}): Promise<IssuedLink> {
  const found = await findOrderByPublicToken(publicToken);
  if (!found) {
    await denied(null, 'order_page', 'invalid_order_token');
    throw new NotFoundError('Order');
  }
  const ctx = await systemCtx(found.workspaceId, { actorName: 'Buyer download', ...(opts.now ? { now: opts.now } : {}) });
  return issueDownloadLink(ctx, found.id, { baseUrl: opts.baseUrl, channel: 'confirmation_page' });
}

export interface DownloadFile {
  bytes: Buffer;
  mime: string;
  filename: string;
  orderNumber: string;
}

function safeFilename(label: string, mime: string): string {
  const ext = mime === 'application/pdf' ? '.pdf' : mime === 'application/zip' ? '.zip' : '';
  const base = label.replace(/[^A-Za-z0-9 ._-]+/g, '').trim().slice(0, 80) || 'download';
  return base.toLowerCase().endsWith(ext) || !ext ? base : `${base}${ext}`;
}

/**
 * Redeem `/d/<token>`: verify the signature and expiry, the delivery, the entitlement and the
 * paid order, then read the private file with an elevated system context of that one
 * workspace. Every decision is logged. Must be called outside any database scope.
 */
export async function redeemDownloadToken(token: string, opts: { now?: () => Date } = {}): Promise<DownloadFile> {
  const now = opts.now ?? (() => new Date());
  const clean = token.length <= 600 && /^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/.test(token) ? token : null;
  const deny = async (resourceId: string, reason: string, workspaceId: string | null = null) => {
    await logAccess(
      { workspaceId, actorType: 'public', actorId: null, resourceType: 'delivery', resourceId, action: 'download', decision: 'deny', reason },
      { now: now() },
    );
  };
  if (!clean) {
    await deny('invalid', 'malformed_token');
    throw new NotFoundError('Download link');
  }
  const [delivery] = await withSystem((tx) => tx.select().from(deliveries).where(eq(deliveries.tokenHash, hashToken(clean))).limit(1));
  if (!delivery) {
    await deny('unknown', 'unknown_token');
    throw new NotFoundError('Download link');
  }
  if (delivery.expiresAt.getTime() <= now().getTime()) {
    await deny(delivery.id, 'expired', delivery.workspaceId);
    throw new BlockedError('link_expired', 'This download link has expired. Open your order page to get a new one.');
  }
  const payload = verifyPayload<{ d?: unknown; w?: unknown }>(DOWNLOAD_PURPOSE, clean, now());
  if (!payload || payload.d !== delivery.id || payload.w !== delivery.workspaceId) {
    await deny(delivery.id, 'bad_signature', delivery.workspaceId);
    throw new NotFoundError('Download link');
  }

  // Elevated, but confined to the one workspace the signed token names.
  const ctx = await systemCtx(delivery.workspaceId, { actorName: 'Buyer download', now });
  const { order, entitlement } = await entitlementOf(ctx, delivery.orderId).catch(async (error: unknown) => {
    await deny(delivery.id, 'not_entitled', delivery.workspaceId);
    throw error;
  });
  if (entitlement.id !== delivery.entitlementId) {
    await deny(delivery.id, 'entitlement_mismatch', delivery.workspaceId);
    throw new ForbiddenError('This link does not belong to that order.');
  }
  const assetId = await deliverableOf(ctx, order, entitlement);
  if (!assetId) {
    await deny(delivery.id, 'file_missing', delivery.workspaceId);
    throw new BlockedError('file_missing', 'The file is not available yet. The seller has been told.');
  }
  const { asset, bytes } = await readAsset(ctx, assetId, { purpose: 'delivery_download' });
  await logAccess(
    { workspaceId: ctx.workspaceId, actorType: 'public', actorId: null, resourceType: 'delivery', resourceId: delivery.id, action: 'download', decision: 'allow', reason: 'entitled' },
    { now: now() },
  );
  await ctx.db(async (tx) => {
    await tx
      .update(deliveries)
      .set({
        downloadCount: sql`${deliveries.downloadCount} + 1`,
        firstDownloadedAt: sql`coalesce(${deliveries.firstDownloadedAt}, ${now().toISOString()}::timestamptz)`,
      })
      .where(and(eq(deliveries.id, delivery.id), eq(deliveries.workspaceId, ctx.workspaceId)));
    if (!delivery.firstDownloadedAt) {
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'delivery.downloaded',
        summary: `The buyer downloaded the file for order ${order.number}.`,
        subjectType: 'delivery',
        subjectId: delivery.id,
        orderId: order.id,
        productId: order.productId,
      });
    }
  });
  return { bytes, mime: asset.mime, filename: safeFilename(asset.label || 'download', asset.mime), orderNumber: order.number };
}

/**
 * Owner or editor: send the buyer their access again (a new `reissue` delivery and email),
 * without a second sale.
 */
export async function reissueDelivery(ctx: Ctx, orderId: string): Promise<Delivery> {
  requireRole(ctx, 'editor');
  const { order, entitlement } = await entitlementOf(ctx, orderId);
  const now = ctx.now();
  return ctx.db(async (tx) => {
    const id = newId('delivery');
    const expiresAt = new Date(now.getTime() + ttlMs(ctx));
    const [delivery] = await tx
      .insert(deliveries)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        entitlementId: entitlement.id,
        orderId: order.id,
        kind: 'reissue',
        channel: 'owner_reissue',
        tokenHash: hashToken(downloadTokenOf({ id, workspaceId: ctx.workspaceId, expiresAt })),
        expiresAt,
        issuedBy: ctx.actor.id ?? ctx.actor.type,
        issuedAt: now,
      })
      .returning();
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'delivery.reissued',
      summary: `Delivery reissued for order ${order.number} by ${ctx.actor.name}. No new sale was made.`,
      subjectType: 'delivery',
      subjectId: id,
      orderId: order.id,
      productId: order.productId,
      detail: { kind: 'reissue', channel: 'owner_reissue' },
    });
    await enqueueJob(ctx, {
      type: 'delivery.send',
      taskKey: `delivery.send:${id}`,
      payload: { deliveryId: id },
      maxAttempts: 6,
      subject: { type: 'order', id: order.id },
    });
    return delivery!;
  });
}

/**
 * The `delivery.send` job: email the buyer the link to their order page. The address is read
 * here and nowhere else, and never logged in full. Must be called outside any database scope.
 */
export async function sendDeliveryEmail(ctx: Ctx, deliveryId: string, opts: { signal?: AbortSignal; baseUrl?: string | null } = {}): Promise<{ emailed: boolean }> {
  const loaded = await ctx.db(async (tx) => {
    const [delivery] = await tx
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.id, deliveryId), eq(deliveries.workspaceId, ctx.workspaceId)))
      .limit(1);
    if (!delivery) return null;
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, delivery.orderId), eq(orders.workspaceId, ctx.workspaceId)))
      .limit(1);
    const product = order ? await readProduct(tx, ctx.workspaceId, order.productId) : null;
    return order ? { delivery, order, product } : null;
  });
  if (!loaded) throw new NotFoundError('Delivery');
  const { delivery, order, product } = loaded;
  if (!order.customerEmail) {
    await logActivity(ctx, {
      workflow: 'commerce',
      action: 'delivery.no_email',
      summary: `No buyer email is known for order ${order.number}; the buyer reaches the download from the order page.`,
      subjectType: 'delivery',
      subjectId: delivery.id,
      orderId: order.id,
    });
    return { emailed: false };
  }
  const link = `${baseUrlOf(opts.baseUrl)}/order/${order.publicToken}`;
  const name = product?.name ?? 'your purchase';
  await sendEmail(ctx, {
    kind: delivery.kind === 'initial' ? 'delivery' : 'delivery.reissue',
    to: order.customerEmail,
    subject: `Your ${name} download (order ${order.number})`.slice(0, 200),
    text: [
      `Thank you for your order ${order.number}.`,
      '',
      `Open your order page to download ${name}:`,
      link,
      '',
      'The page gives you a fresh download link each time you need one.',
    ].join('\n'),
    orderId: order.id,
    idempotencyKey: `delivery:${delivery.id}`,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  await logActivity(ctx, {
    workflow: 'commerce',
    action: 'delivery.sent',
    summary: `Delivery email for order ${order.number} handed to the email provider (${delivery.kind}).`,
    subjectType: 'delivery',
    subjectId: delivery.id,
    orderId: order.id,
  });
  return { emailed: true };
}
