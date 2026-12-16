/**
 * The private access test of one account (REQUIREMENTS D1). It is an ordinary upload with the
 * safest non-public mode the platform has: YouTube `private`, TikTok "only me" (SELF_ONLY) or an
 * inbox draft. Platforms without one are refused (Instagram: no private or draft mode, and posts
 * cannot be deleted by API) and the owner is pointed to the export. The release job sends it;
 * when its status comes back, `finishAccessTest` (release.ts) checks the returned status, the
 * visibility and the disclosure fields, and only then sets `capabilities.directPublish`.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { publications } from '@/db/schema';
import type { PublicationDisclosure } from '@/db/types';
import { BlockedError, NotFoundError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { actorLabel, assertNotPaused, enqueueJob, logActivity, requireRole, type Ctx } from '@/server/core';
import { disclosureFor, getCreative, getRender, getScriptRevision, latestApprovedRender } from '@/server/creative';
import { getProduct } from '@/server/evidence';
import { accessTestSupport, type PublishPlatform } from '@/server/providers/publishing';
import { getAccountRow } from './accounts';
import { publicationHash } from './publications';
import { AFFILIATE_EXPLANATION, CHANNEL_LABEL, PUBLICATION_SUBJECT, commercialFor, isPublishPlatform, type Publication } from './types';

export interface AccessTestStarted {
  publication: Publication;
  /** How the test runs on this platform, e.g. `privacyStatus=private`. */
  mode: string | null;
  /** False when a test of this account was already running; that one is returned. */
  created: boolean;
}

/**
 * Start the private access test of one account with an approved render. Owner only (enabling
 * direct publishing is an account permission, REQUIREMENTS W2). The returned publication is
 * queued; the capability is set only after the provider's answer has been verified.
 */
export async function runAccessTest(ctx: Ctx, accountId: string, input: { renderId: string; mode?: 'private' | 'draft' }): Promise<AccessTestStarted> {
  requireRole(ctx, 'owner');
  const account = await getAccountRow(ctx, accountId);
  if (!account) throw new NotFoundError('Account');
  if (!isPublishPlatform(account.platform)) throw new BlockedError('access_test_unsupported', 'This account cannot be posted to through Upload-Post.');
  const platform: PublishPlatform = account.platform;
  const support = accessTestSupport(platform);
  if (!support.supported) {
    throw new BlockedError('access_test_unsupported', `${support.note} Post the export yourself instead; direct publishing stays off for this account.`, { platform });
  }
  if (account.status !== 'connected') {
    throw new BlockedError('account_unavailable', account.status === 'needs_reauth' ? 'Reconnect the account before testing it.' : 'The account is not connected.');
  }
  if (platform === 'tiktok' && account.meta?.canTikTok === false) {
    throw new BlockedError('plan_limit', 'Posting to TikTok needs a paid Upload-Post plan (Basic or higher). Upgrade the plan or keep posting natively.');
  }
  await assertNotPaused(ctx, 'marketing');

  const render = await getRender(ctx, input.renderId);
  if (!render) throw new NotFoundError('Render');
  const latest = await latestApprovedRender(ctx, render.creativeId);
  if (!latest || latest.render.id !== render.id) {
    throw new BlockedError('not_approved', 'Use the latest approved video for the access test; even a private post shows only approved content.');
  }
  const creative = await getCreative(ctx, render.creativeId);
  if (!creative) throw new NotFoundError('Creative');
  const product = await getProduct(ctx, creative.campaign.productId);
  const relationship = product?.commercialRelationship ?? 'seller_owned';
  const revision = await getScriptRevision(ctx, render.scriptRevisionId);
  const commercial = commercialFor(relationship);
  const disclosure: PublicationDisclosure = {
    aiGenerated: true,
    commercial,
    onScreenLabel: revision?.disclosureText?.trim() || disclosureFor(ctx.workspace.settings, product?.name ?? 'this product', relationship),
    ...(commercial === 'affiliate' ? { affiliateExplanation: AFFILIATE_EXPLANATION } : {}),
  };
  const platformOptions: Record<string, unknown> = platform === 'tiktok' ? { tiktok: { accessTestMode: input.mode === 'draft' ? 'draft' : 'private' } } : {};
  const now = ctx.now();
  const title = `Access test ${now.toISOString().slice(0, 10)}`;
  const postText = 'Private access test from the studio. Not for the public.';

  return ctx.db(async (tx) => {
    const [running] = await tx
      .select()
      .from(publications)
      .where(
        and(
          eq(publications.workspaceId, ctx.workspaceId),
          eq(publications.connectedAccountId, account.id),
          eq(publications.isAccessTest, true),
          inArray(publications.status, ['queued', 'publishing']),
        ),
      )
      .limit(1)
      .for('update');
    if (running) return { publication: running, mode: support.mode, created: false };

    const id = newId('publication');
    const contentHash = publicationHash({
      postText,
      title,
      renderHash: latest.renderHash,
      connectedAccountId: account.id,
      channel: platform,
      placement: 'TEST',
      linkId: null,
      scheduledAt: null,
      disclosure,
      platformOptions,
    });
    const [pub] = await tx
      .insert(publications)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        campaignId: creative.campaignId,
        creativeId: creative.id,
        renderId: render.id,
        connectedAccountId: account.id,
        channel: platform,
        placementCode: 'TEST',
        placement: 'none',
        mode: 'direct',
        title,
        postText,
        linkId: null,
        disclosure,
        platformOptions,
        contentHash,
        status: 'queued',
        idempotencyKey: randomUUID(),
        providerResult: { requestedBy: actorLabel(ctx), releaseSeq: 1 },
        isAccessTest: true,
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await enqueueJob(ctx, {
      type: 'publication.release',
      taskKey: `publication.release:${id}:1`,
      payload: { publicationId: id, campaignId: creative.campaignId, accessTest: true },
      subject: { type: PUBLICATION_SUBJECT, id },
      maxAttempts: 5,
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'account.access_test_started',
      summary: `Private access test started on ${account.label} (${support.mode ?? 'private'}) with video ${creative.code}. ${CHANNEL_LABEL[platform]} posting stays off until the result is verified.`,
      subjectType: 'connected_account',
      subjectId: account.id,
      detail: { publicationId: id, renderId: render.id },
      campaignId: creative.campaignId,
      productId: creative.campaign.productId,
    });
    return { publication: pub!, mode: support.mode, created: true };
  });
}
