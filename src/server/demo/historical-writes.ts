/**
 * The only rows the demo seed writes into other domains' tables, each because the owning
 * domain offers no way to create it, and each kept to the columns that domain itself fills:
 *
 * - Platform views (distribution `platform_metrics`): views are counts the platforms report.
 *   The publishing simulator invents its own view counts, so the sample month's exact figures
 *   (18,000 and 6,000; H1's 42,000 / 68,000 / 120,000) are recorded as a platform capture of
 *   the sample's published posts, label `observed`, marked `source: demo_seed`.
 * - Backdated traffic of the H1 comparison month (traffic `clicks`, `visitor_sessions`,
 *   `session_clicks`): every order of that month goes through the real redirect, session,
 *   checkout and payment, but the clicks and visits that did not buy (2,500 clicks, 1,200
 *   sessions) are written in bulk, with the same columns the redirect and the session
 *   handshake write, so seeding stays fast. They carry no personal data (random opaque keys).
 * - The deliverable file of the sample product (evidence `products.deliverable_asset_id`):
 *   no exported function sets it yet; without it a paid sample order has nothing to deliver.
 */
import { and, eq } from 'drizzle-orm';
import { clicks, platformMetrics, products, sessionClicks, visitorSessions } from '@/db/schema';
import { hashToken, sha256Hex } from '@/lib/crypto';
import { newId, newSecretToken } from '@/lib/ids';
import type { Ctx } from '@/server/core';

export async function recordPlatformViews(ctx: Ctx, input: { publicationId: string; views: number; channel: string }): Promise<void> {
  await ctx.db((tx) =>
    tx.insert(platformMetrics).values({
      id: newId('platformMetric'),
      workspaceId: ctx.workspaceId,
      publicationId: input.publicationId,
      capturedAt: ctx.now(),
      views: input.views,
      likes: Math.floor(input.views * 0.04),
      comments: Math.floor(input.views * 0.004),
      shares: Math.floor(input.views * 0.002),
      label: 'observed',
      raw: { source: 'demo_seed', platform: input.channel, sample: true },
    }),
  );
}

export async function setProductDeliverable(ctx: Ctx, productId: string, assetId: string): Promise<void> {
  await ctx.db((tx) =>
    tx
      .update(products)
      .set({ deliverableAssetId: assetId })
      .where(and(eq(products.workspaceId, ctx.workspaceId), eq(products.id, productId))),
  );
}

export interface BulkTraffic {
  linkId: string;
  landingPageId: string;
  /** When each human click happened. */
  clickTimes: Date[];
  /** How many of those clicks opened the page (the first ones, in order). */
  sessions: number;
}

/** Human clicks on a link, and sessions for the first `sessions` of them (opt-out consent, phone). */
export async function recordBulkTraffic(ctx: Ctx, input: BulkTraffic): Promise<void> {
  const clickRows = input.clickTimes.map((occurredAt) => ({
    id: newId('click'),
    workspaceId: ctx.workspaceId,
    linkId: input.linkId,
    occurredAt,
    classification: 'human' as const,
    device: 'mobile' as const,
    referrerHost: null,
  }));
  const sessionRows = clickRows.slice(0, input.sessions).map((click) => ({
    id: newId('visitorSession'),
    workspaceId: ctx.workspaceId,
    tokenHash: hashToken(newSecretToken()),
    visitorKey: sha256Hex(`visitor:${newSecretToken()}`),
    landingPageId: input.landingPageId,
    firstClickId: click.id,
    lastClickId: click.id,
    lastClickAt: click.occurredAt,
    consent: 'unset' as const,
    device: 'mobile' as const,
    startedAt: new Date(click.occurredAt.getTime() + 20_000),
    lastSeenAt: new Date(click.occurredAt.getTime() + 80_000),
  }));
  await ctx.db(async (tx) => {
    for (let i = 0; i < clickRows.length; i += 500) await tx.insert(clicks).values(clickRows.slice(i, i + 500));
    for (let i = 0; i < sessionRows.length; i += 500) {
      const chunk = sessionRows.slice(i, i + 500);
      await tx.insert(visitorSessions).values(chunk);
      await tx.insert(sessionClicks).values(
        chunk.map((row) => ({
          id: newId('sessionClick'),
          workspaceId: ctx.workspaceId,
          sessionId: row.id,
          clickId: row.firstClickId,
          linkId: input.linkId,
          occurredAt: row.lastClickAt,
        })),
      );
    }
  });
}
