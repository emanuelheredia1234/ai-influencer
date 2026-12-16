/**
 * Publications: one release of one approved render to one placement (REQUIREMENTS C5, D3, D4).
 *
 * - The release record keeps the approved render, account, channel, placement, link, post text,
 *   disclosure and scheduled time; its content hash (ARCHITECTURE §8) is what the owner
 *   approves. Any material edit changes the hash and expires the approval.
 * - Three independent disclosure checks (D4): fictional presenter, commercial relationship,
 *   verified claims (the script's approval). A platform label never turns a fictional story
 *   into evidence.
 * - A second live publication of the same render to the same account and placement is refused;
 *   an older draft of the same creative for the same account and placement is held as stale.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { platformMetrics, publications, replyDrafts } from '@/db/schema';
import type { Channel, PublicationDisclosure } from '@/db/types';
import { BlockedError, ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { newId } from '@/lib/ids';
import {
  actorLabel,
  activeHolds,
  assertNotHeld,
  assertNotPaused,
  decideApproval,
  enqueueJob,
  expireApprovals,
  getJobByTaskKey,
  getValidApproval,
  listActivity,
  listApprovals,
  logActivity,
  placeHold,
  releaseHolds,
  requestApproval,
  requireRole,
  resolveAttention,
  setDependencies,
  type ActivityEntry,
  type Approval,
  type Ctx,
  type DependencyRef,
  type Hold,
  type Job,
} from '@/server/core';
import { disclosureFor, getCreative, getRender, getScriptRevision, latestApprovedRender, listCreatives, type Render } from '@/server/creative';
import { getOfferVersion, getProduct } from '@/server/evidence';
import { httpUrlOrNull } from '@/server/providers/publishing';
import { createLink, getLink, listLandingPages, listLinks, type Link } from '@/server/traffic';
import { getAccountRow, listAccounts, toAccountView, type AccountView } from './accounts';
import { CHANNEL_RULES, type ChannelRule } from './channels';
import { readCampaignProductId, readCreativeLabels, type CreativeLabel } from './external-reads';
import { checkDestination } from './provider';
import {
  AFFILIATE_EXPLANATION,
  CHANNEL_LABEL,
  CHANNELS,
  EDITABLE_STATUSES,
  LIVE_STATUSES,
  PUBLICATION_SUBJECT,
  commercialFor,
  isPublishPlatform,
  type ConnectedAccount,
  type PlatformMetric,
  type Publication,
  type PublicationStatus,
  type ReplyDraft,
} from './types';

/* ───────────── input ───────────── */

const PLACEMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;

const tiktokOptions = z
  .object({
    privacyLevel: z.enum(['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY']).optional(),
    postMode: z.enum(['DIRECT_POST', 'MEDIA_UPLOAD']).optional(),
    disableComment: z.boolean().optional(),
    disableDuet: z.boolean().optional(),
    disableStitch: z.boolean().optional(),
    coverTimestampMs: z.number().int().min(0).max(600_000).optional(),
    disableInboxFallback: z.boolean().optional(),
    accessTestMode: z.enum(['private', 'draft']).optional(),
  })
  .strict();
const instagramOptions = z
  .object({
    mediaType: z.enum(['REELS', 'STORIES']).optional(),
    shareToFeed: z.boolean().optional(),
    thumbOffsetMs: z.number().int().min(0).max(900_000).optional(),
    firstComment: z.string().max(2200).optional(),
  })
  .strict();
const youtubeOptions = z
  .object({
    tags: z.array(z.string().min(2).max(100)).max(30).optional(),
    categoryId: z.string().regex(/^\d{1,3}$/).optional(),
    privacyStatus: z.enum(['public', 'unlisted', 'private']).optional(),
    madeForKids: z.boolean().optional(),
    notifySubscribers: z.boolean().optional(),
    firstComment: z.string().max(5000).optional(),
  })
  .strict();

export const platformOptionsSchema = z
  .object({ tiktok: tiktokOptions.optional(), instagram: instagramOptions.optional(), youtube: youtubeOptions.optional() })
  .strict();
export type PlatformOptions = z.infer<typeof platformOptionsSchema>;

const disclosureSchema = z
  .object({
    aiGenerated: z.boolean(),
    commercial: z.enum(['own_brand', 'paid_partnership', 'affiliate', 'none']),
    onScreenLabel: z.string().trim().min(1).max(200),
    affiliateExplanation: z.string().trim().max(300).optional(),
  })
  .strict();

const dateInput = z.union([z.date(), z.string().trim().min(1)]).transform((value, issue) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    issue.issues.push({ code: 'custom', message: 'Enter a valid date and time.', input: value });
    return z.NEVER;
  }
  return date;
});

const createSchema = z.object({
  creativeId: z.string().min(1).max(64),
  connectedAccountId: z.string().min(1).max(64).nullable(),
  channel: z.enum(CHANNELS as unknown as [Channel, ...Channel[]]),
  placementCode: z.string().trim().regex(PLACEMENT_RE, 'Use a short placement code such as P1 (letters, digits, - and _).'),
  mode: z.enum(['export', 'direct', 'scheduled']),
  postText: z.string().trim().max(2200, 'The post text can be at most 2,200 characters.'),
  title: z.string().trim().min(1, 'A title is required.').max(100, 'The title can be at most 100 characters (YouTube’s limit).'),
  scheduledAt: dateInput.nullish(),
  platformOptions: platformOptionsSchema.optional(),
  linkId: z.string().min(1).max(64).nullish(),
  destinationUrl: z.string().trim().min(1).max(2000).nullish(),
  disclosure: disclosureSchema.partial().optional(),
});

export type CreatePublicationInput = z.input<typeof createSchema>;

const editSchema = z.object({
  postText: z.string().trim().max(2200).optional(),
  title: z.string().trim().min(1).max(100).optional(),
  scheduledAt: dateInput.nullish(),
  platformOptions: platformOptionsSchema.optional(),
  disclosure: disclosureSchema.partial().optional(),
});
export type EditPublicationInput = z.input<typeof editSchema>;

function parseOrThrow<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new ValidationError(issue?.message ?? 'Check the publication details.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
}

/* ───────────── hash ───────────── */

export interface HashInput {
  postText: string;
  title: string;
  renderHash: string;
  connectedAccountId: string | null;
  channel: Channel;
  placement: string;
  linkId: string | null;
  scheduledAt: Date | null;
  disclosure: PublicationDisclosure;
  platformOptions: Record<string, unknown>;
}

/** Content hash a publication approval binds to (ARCHITECTURE §8). */
export function publicationHash(input: HashInput): string {
  return contentHash({
    postText: input.postText,
    title: input.title,
    renderHash: input.renderHash,
    connectedAccountId: input.connectedAccountId,
    channel: input.channel,
    placement: input.placement,
    linkId: input.linkId,
    scheduledAt: input.scheduledAt ? input.scheduledAt.toISOString() : null,
    disclosure: input.disclosure,
    platformOptions: input.platformOptions,
  });
}

function hashOf(pub: Publication, renderHash: string): string {
  return publicationHash({
    postText: pub.postText,
    title: pub.title,
    renderHash,
    connectedAccountId: pub.connectedAccountId,
    channel: pub.channel,
    placement: pub.placementCode,
    linkId: pub.linkId,
    scheduledAt: pub.scheduledAt,
    disclosure: pub.disclosure,
    platformOptions: pub.platformOptions,
  });
}

/** What the approval covers, in words the owner reads with the request. */
function bindingOf(pub: Publication, renderHash: string, link: Link | null, account: ConnectedAccount | null): Record<string, unknown> {
  return {
    postText: pub.postText,
    title: pub.title,
    renderId: pub.renderId,
    renderHash,
    account: account ? { id: account.id, label: account.label } : null,
    channel: pub.channel,
    placement: pub.placementCode,
    link: link ? { id: link.id, slug: link.slug, code: link.code } : null,
    scheduledAt: pub.scheduledAt ? pub.scheduledAt.toISOString() : null,
    mode: pub.mode,
    disclosure: pub.disclosure,
    platformOptions: pub.platformOptions,
  };
}

/* ───────────── reads ───────────── */

export async function loadPublication(ctx: Ctx, id: string, opts: { lock?: boolean } = {}): Promise<Publication | null> {
  const rows = await ctx.db((tx) => {
    const q = tx
      .select()
      .from(publications)
      .where(and(eq(publications.workspaceId, ctx.workspaceId), eq(publications.id, id)))
      .limit(1);
    return opts.lock ? q.for('update') : q;
  });
  return rows[0] ?? null;
}

export async function requirePublication(ctx: Ctx, id: string, opts: { lock?: boolean } = {}): Promise<Publication> {
  const pub = await loadPublication(ctx, id, opts);
  if (!pub) throw new NotFoundError('Publication');
  return pub;
}

export async function productIdOf(ctx: Ctx, pub: Pick<Publication, 'campaignId'>): Promise<string | null> {
  return readCampaignProductId(ctx, pub.campaignId);
}

/** Update a publication and keep `updatedAt` current. */
export async function patchPublication(
  ctx: Ctx,
  id: string,
  patch: Partial<typeof publications.$inferInsert>,
  onlyIf?: { status: PublicationStatus | readonly PublicationStatus[] },
): Promise<Publication | null> {
  const statusCond = onlyIf
    ? Array.isArray(onlyIf.status)
      ? inArray(publications.status, onlyIf.status as PublicationStatus[])
      : eq(publications.status, onlyIf.status as PublicationStatus)
    : undefined;
  const [row] = await ctx.db((tx) =>
    tx
      .update(publications)
      .set({ ...patch, updatedAt: ctx.now() })
      .where(and(eq(publications.workspaceId, ctx.workspaceId), eq(publications.id, id), ...(statusCond ? [statusCond] : [])))
      .returning(),
  );
  return row ?? null;
}

/** Merge keys into `providerResult` (one statement, so concurrent writers do not lose keys). */
export async function mergeProviderResult(
  ctx: Ctx,
  id: string,
  values: Record<string, unknown>,
  patch: Partial<typeof publications.$inferInsert> = {},
  onlyIf?: { status: readonly PublicationStatus[] },
): Promise<Publication | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .update(publications)
      .set({ ...patch, providerResult: sql`${publications.providerResult} || ${JSON.stringify(values)}::jsonb`, updatedAt: ctx.now() })
      .where(
        and(
          eq(publications.workspaceId, ctx.workspaceId),
          eq(publications.id, id),
          ...(onlyIf ? [inArray(publications.status, onlyIf.status as PublicationStatus[])] : []),
        ),
      )
      .returning(),
  );
  return row ?? null;
}

/* ───────────── disclosure (D4) ───────────── */

export interface DisclosureCheck {
  key: 'fictional_presenter' | 'commercial_relationship' | 'claims_verified';
  label: string;
  ok: boolean;
  note: string;
}

export async function disclosureChecks(ctx: Ctx, pub: Publication, render?: Render | null): Promise<DisclosureCheck[]> {
  const settings = ctx.workspace.settings;
  const d = pub.disclosure;
  const label = d.onScreenLabel.toLowerCase();
  const aiLabel = settings.disclosure.aiPresenterLabel.trim().toLowerCase();
  const fictionalOk = d.aiGenerated === true && label.includes(aiLabel);

  const productId = await productIdOf(ctx, pub);
  const product = productId ? await getProduct(ctx, productId) : null;
  const relationship = product?.commercialRelationship ?? 'seller_owned';
  const expected = commercialFor(relationship);
  let commercialOk = true;
  let commercialNote = 'No commercial relationship to disclose.';
  if (expected !== 'none') {
    const saysAd = /\bad\b/.test(label) || label.includes('paid partnership') || label.includes('sponsored');
    if (d.commercial !== expected) {
      commercialOk = false;
      commercialNote = `The product is ${relationship.replace('_', ' ')}: the post must be marked ${expected.replace('_', ' ')}, not ${d.commercial.replace('_', ' ')}.`;
    } else if (!saysAd) {
      commercialOk = false;
      commercialNote = 'The on-screen label must say it is an ad.';
    } else if (expected === 'affiliate' && !`${d.affiliateExplanation ?? ''} ${pub.postText}`.toLowerCase().includes('commission')) {
      commercialOk = false;
      commercialNote = 'An affiliate post must explain the commission in plain words.';
    } else {
      commercialNote =
        expected === 'own_brand'
          ? 'Marked as the seller’s own brand (TikTok “your brand”), and the label says it is an ad.'
          : expected === 'affiliate'
            ? 'Marked as branded content and the commission is explained.'
            : 'Marked as a paid partnership.';
    }
  }

  const r = render === undefined ? await getRender(ctx, pub.renderId) : render;
  const revision = r ? await getScriptRevision(ctx, r.scriptRevisionId) : null;
  const scriptApproved = Boolean(
    revision && revision.status === 'approved' && (await getValidApproval(ctx, 'script_revision', revision.id, revision.contentHash)),
  );

  return [
    {
      key: 'fictional_presenter',
      label: 'Fictional presenter disclosed',
      ok: fictionalOk,
      note: fictionalOk
        ? `Platform AI label on, and the video says “${settings.disclosure.aiPresenterLabel}”.`
        : `The AI label must be on and the on-screen label must say “${settings.disclosure.aiPresenterLabel}”.`,
    },
    { key: 'commercial_relationship', label: 'Commercial relationship disclosed', ok: commercialOk, note: commercialNote },
    {
      key: 'claims_verified',
      label: 'Product claims verified',
      ok: scriptApproved,
      note: scriptApproved
        ? `The script (revision ${revision!.revisionNo}) is approved; every claim in it is approved with evidence.`
        : 'The script this video was made from is no longer approved. A platform label cannot stand in for verified claims.',
    },
  ];
}

function assertDisclosureOk(checks: DisclosureCheck[]): void {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    throw new BlockedError('disclosure_incomplete', failed.map((c) => c.note).join(' '), { checks: failed.map((c) => c.key) });
  }
}

/* ───────────── account gate ───────────── */

/** Direct publishing to an account is refused until a private access test proved it (D1). */
export function assertCanPostTo(account: ConnectedAccount | null, channel: Channel, mode: 'direct' | 'scheduled'): ConnectedAccount {
  if (!isPublishPlatform(channel)) {
    throw new ValidationError(`${CHANNEL_LABEL[channel]} cannot be posted through Upload-Post. Use export.`);
  }
  if (!account) throw new ValidationError('Choose the account to post to.');
  if (account.platform !== channel) throw new ValidationError(`That account is on ${account.platform}, not ${CHANNEL_LABEL[channel]}.`);
  if (account.status !== 'connected') {
    throw new BlockedError('account_unavailable', account.status === 'needs_reauth' ? 'The account must be reconnected first.' : 'The account is not connected.');
  }
  const caps = account.capabilities ?? {};
  if (!caps.directPublish) {
    throw new BlockedError('access_not_proven', `Direct publishing to ${account.label} is off until a private access test passes. Export the video instead.`);
  }
  if (mode === 'scheduled' && !caps.scheduling) {
    throw new BlockedError('access_not_proven', `Scheduling to ${account.label} is off until a private access test passes.`);
  }
  if (channel === 'tiktok' && account.meta?.canTikTok === false) {
    throw new BlockedError('plan_limit', 'Posting to TikTok needs a paid Upload-Post plan (Basic or higher). Export the video instead.');
  }
  return account;
}

function checkScheduledAt(scheduledAt: Date | null | undefined, now: Date): Date {
  if (!scheduledAt) throw new ValidationError('Choose when the post should go out.', { fieldErrors: { scheduledAt: ['Choose a time.'] } });
  if (scheduledAt.getTime() < now.getTime() + 3 * 60_000) {
    throw new ValidationError('A scheduled post must be at least three minutes ahead.', { fieldErrors: { scheduledAt: ['Choose a later time.'] } });
  }
  if (scheduledAt.getTime() > now.getTime() + 365 * 86_400_000) {
    throw new ValidationError('A post can be scheduled at most a year ahead.', { fieldErrors: { scheduledAt: ['Choose an earlier time.'] } });
  }
  return scheduledAt;
}

/* ───────────── create ───────────── */

async function sharedProfileLink(ctx: Ctx, campaignId: string, channel: Channel, rule: ChannelRule): Promise<Link | null> {
  const existing = await listLinks(ctx, { campaignId, status: 'active' });
  return existing.find((l) => l.kind === 'profile_shared' && l.channel === channel && l.placement === rule.linkPlacement) ?? null;
}

type Destination = { kind: 'landing_page'; landingPageId: string } | { kind: 'external'; url: string; check: Awaited<ReturnType<typeof checkDestination>> };

/**
 * Where a new tracked link points: the campaign's landing page, else the landing page the
 * campaign's own tracked links already lead to, else the product's published landing page,
 * else the offer's checkout. Network check outside any transaction.
 */
async function resolveDestination(
  ctx: Ctx,
  campaign: { id: string; productId: string; landingPageId: string | null; offerVersionId: string | null },
  override?: string | null,
): Promise<Destination> {
  if (!override) {
    const landingPageId = campaign.landingPageId ?? (await campaignLandingPage(ctx, campaign.id, campaign.productId));
    if (landingPageId) return { kind: 'landing_page', landingPageId };
  }
  let url = override ?? null;
  if (!url && campaign.offerVersionId) url = (await getOfferVersion(ctx, campaign.offerVersionId))?.checkoutUrl ?? null;
  if (!url) {
    throw new BlockedError('invalid_destination', 'This campaign has no landing page or checkout link yet. Add a destination before preparing a post.');
  }
  const check = await checkDestination(ctx, url);
  if (!check.ok) throw new BlockedError('invalid_destination', `Invalid destination: the page did not open (${check.note ?? `status ${check.status ?? 'unknown'}`}).`);
  return { kind: 'external', url, check };
}

/** A landing page the owner already chose for this campaign (through a tracked link), else the product's live page. */
async function campaignLandingPage(ctx: Ctx, campaignId: string, productId: string): Promise<string | null> {
  const linked = (await listLinks(ctx, { campaignId, status: 'active' })).find((l) => l.destinationKind === 'landing_page' && l.landingPageId);
  if (linked?.landingPageId) return linked.landingPageId;
  const live = (await listLandingPages(ctx)).find((p) => p.productId === productId && p.status === 'published' && !p.isDemo);
  return live?.id ?? null;
}

export interface CreatedPublication {
  publication: Publication;
  approval: Approval;
  link: Link | null;
  /** Older drafts of the same creative, account and placement that were held as stale (C5). */
  heldStale: string[];
}

export async function createPublication(ctx: Ctx, raw: CreatePublicationInput): Promise<CreatedPublication> {
  requireRole(ctx, 'editor');
  const input = parseOrThrow(createSchema, raw);
  const now = ctx.now();
  const rule = CHANNEL_RULES[input.channel];

  const creative = await getCreative(ctx, input.creativeId);
  if (!creative) throw new NotFoundError('Creative');
  const approved = await latestApprovedRender(ctx, creative.id);
  if (!approved) {
    throw new BlockedError('not_approved', `Video ${creative.code} has no approved render. Approve a render before preparing a post.`);
  }
  const account = input.connectedAccountId ? await getAccountRow(ctx, input.connectedAccountId) : null;
  if (input.connectedAccountId && !account) throw new NotFoundError('Account');
  if (account && account.platform !== input.channel) {
    throw new ValidationError(`That account is on ${account.platform}, not ${CHANNEL_LABEL[input.channel]}.`);
  }
  if (input.mode !== 'export') assertCanPostTo(account, input.channel, input.mode);
  const scheduledAt = input.mode === 'scheduled' ? checkScheduledAt(input.scheduledAt, now) : (input.scheduledAt ?? null);

  const productId = creative.campaign.productId;
  const product = await getProduct(ctx, productId);
  const relationship = product?.commercialRelationship ?? 'seller_owned';
  const revision = await getScriptRevision(ctx, approved.render.scriptRevisionId);
  const commercial = commercialFor(relationship);
  const disclosure: PublicationDisclosure = {
    aiGenerated: true,
    commercial,
    onScreenLabel: revision?.disclosureText?.trim() || disclosureFor(ctx.workspace.settings, product?.name ?? 'this product', relationship),
    ...(commercial === 'affiliate' ? { affiliateExplanation: AFFILIATE_EXPLANATION } : {}),
    ...(input.disclosure ?? {}),
  };
  const platformOptions = (input.platformOptions ?? {}) as Record<string, unknown>;

  // Tracked link: an existing one the owner chose, the shared profile link, or a new one.
  let link: Link | null = null;
  if (input.linkId) {
    link = await getLink(ctx, input.linkId);
    if (!link || link.status !== 'active') throw new NotFoundError('Link');
    if (link.campaignId && link.campaignId !== creative.campaignId) throw new ValidationError('That link belongs to another campaign.');
  } else if (rule.linkMode !== 'placement') {
    link = await sharedProfileLink(ctx, creative.campaignId, input.channel, rule);
  }
  const destination = link ? null : await resolveDestination(ctx, creative.campaign, input.destinationUrl);

  const accountKey = input.connectedAccountId ?? `channel:${input.channel}`;
  const lockKey = `distribution:publication:${ctx.workspaceId}:${creative.id}:${accountKey}:${input.placementCode}`;

  const result = await ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const sameTarget = and(
      eq(publications.workspaceId, ctx.workspaceId),
      eq(publications.creativeId, creative.id),
      eq(publications.isAccessTest, false),
      eq(publications.placementCode, input.placementCode),
      input.connectedAccountId
        ? eq(publications.connectedAccountId, input.connectedAccountId)
        : and(isNull(publications.connectedAccountId), eq(publications.channel, input.channel)),
      inArray(publications.status, LIVE_STATUSES as PublicationStatus[]),
    );
    const live = await tx.select().from(publications).where(sameTarget);
    const duplicate = live.find((p) => p.renderId === approved.render.id);
    if (duplicate) {
      throw new ConflictError(
        `This video is already prepared for ${account ? account.label : CHANNEL_LABEL[input.channel]} at placement ${input.placementCode} (${duplicate.status.replace('_', ' ')}). Open that publication instead of preparing a second one.`,
        { publicationId: duplicate.id },
      );
    }

    const id = newId('publication');
    const [inserted] = await tx
      .insert(publications)
      .values({
        id,
        workspaceId: ctx.workspaceId,
        campaignId: creative.campaignId,
        creativeId: creative.id,
        renderId: approved.render.id,
        connectedAccountId: input.connectedAccountId ?? null,
        channel: input.channel,
        placementCode: input.placementCode,
        placement: rule.linkPlacement,
        mode: input.mode,
        title: input.title,
        postText: input.postText,
        linkId: link?.id ?? null,
        disclosure,
        platformOptions,
        scheduledAt,
        contentHash: 'pending',
        status: 'draft',
        // Persisted before any provider call: the request id and Idempotency-Key of every send (D3, F5).
        idempotencyKey: randomUUID(),
        providerResult: {},
        createdBy: actorLabel(ctx),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    let pub = inserted!;

    if (!link && destination) {
      link = await createLink(ctx, {
        campaignId: creative.campaignId,
        creativeId: rule.linkMode === 'placement' ? creative.id : null,
        publicationId: rule.linkMode === 'placement' ? pub.id : null,
        placementCode: rule.linkMode === 'placement' ? input.placementCode : rule.linkPlacement.replace(/_/g, '-').slice(0, 24),
        kind: rule.linkMode === 'placement' ? 'placement' : 'profile_shared',
        channel: input.channel,
        destination: destination.kind === 'landing_page' ? destination : { kind: 'external', url: destination.url },
        destinationCheck: destination.kind === 'external' ? destination.check : null,
      });
    }

    const hash = publicationHash({
      postText: pub.postText,
      title: pub.title,
      renderHash: approved.renderHash,
      connectedAccountId: pub.connectedAccountId,
      channel: pub.channel,
      placement: pub.placementCode,
      linkId: link?.id ?? null,
      scheduledAt: pub.scheduledAt,
      disclosure,
      platformOptions,
    });
    const [withHash] = await tx
      .update(publications)
      .set({ linkId: link?.id ?? null, contentHash: hash, status: 'awaiting_approval', updatedAt: now })
      .where(eq(publications.id, pub.id))
      .returning();
    pub = withHash!;

    // Older drafts of this creative for the same target, made from another render, are stale (C5).
    const heldStale: string[] = [];
    for (const old of live.filter((p) => ['draft', 'awaiting_approval', 'approved'].includes(p.status))) {
      await placeHold(ctx, {
        subjectType: PUBLICATION_SUBJECT,
        subjectId: old.id,
        reasonCode: 'stale_draft',
        reason: 'A newer approved video was prepared for the same account and placement.',
        detail: { newerPublicationId: pub.id, renderId: old.renderId, newerRenderId: pub.renderId },
        causedByType: PUBLICATION_SUBJECT,
        causedById: pub.id,
        workflow: 'distribution',
      });
      heldStale.push(old.id);
    }

    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, dependenciesOf(approved.videoAssetId, revision?.id ?? null, revision?.evidenceClaimIds ?? [], creative.campaign.offerVersionId));

    const approval = await requestApproval(ctx, {
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      contentHash: hash,
      binding: bindingOf(pub, approved.renderHash, link, account),
      costMinor: 0,
      workflow: 'distribution',
      note: `${modeWords(pub)} ${creative.code} on ${account ? account.label : CHANNEL_LABEL[pub.channel]}.`,
      attention: {
        title: `Approve ${CHANNEL_LABEL[pub.channel]} post of ${creative.code}`,
        body: `${modeWords(pub)}: review the text, video, link, time and disclosure before it is released. Any edit needs a fresh approval.`,
        actionLabel: 'Review publication',
        actionHref: `/app/publish/${pub.id}`,
        campaignId: pub.campaignId,
        productId,
      },
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.created',
      summary: `Prepared ${modeWords(pub).toLowerCase()} of ${creative.code} for ${account ? account.label : CHANNEL_LABEL[pub.channel]} (placement ${pub.placementCode}${link ? `, link ${link.code}` : ''}).`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { mode: pub.mode, channel: pub.channel, renderId: pub.renderId, linkId: link?.id ?? null, contentHash: hash, heldStale },
      campaignId: pub.campaignId,
      productId,
    });
    return { publication: pub, approval, link, heldStale };
  });
  return result;
}

/**
 * What a post relies on. A hold placed on its script revision or its offer holds an approved or
 * scheduled post at once (core `placeHold`), not only when the release step rechecks it (F2).
 */
function dependenciesOf(videoAssetId: string, scriptRevisionId: string | null, claimIds: string[], offerVersionId: string | null): DependencyRef[] {
  return [
    { type: 'asset', id: videoAssetId },
    ...(scriptRevisionId ? [{ type: 'script_revision' as const, id: scriptRevisionId }] : []),
    ...claimIds.map((id) => ({ type: 'claim' as const, id })),
    ...(offerVersionId ? [{ type: 'offer_version' as const, id: offerVersionId }] : []),
  ];
}

export function modeWords(pub: Pick<Publication, 'mode' | 'isAccessTest'>): string {
  if (pub.isAccessTest) return 'Private access test';
  return pub.mode === 'export' ? 'Export' : pub.mode === 'scheduled' ? 'Scheduled post' : 'Direct post';
}

/* ───────────── edit (D3: any material edit expires the approval) ───────────── */

export async function editPublication(ctx: Ctx, id: string, raw: EditPublicationInput): Promise<{ publication: Publication; changed: boolean }> {
  requireRole(ctx, 'editor');
  const patch = parseOrThrow(editSchema, raw);
  const render = await currentRender(ctx, id);
  return ctx.db(async (tx) => {
    const pub = await requirePublication(ctx, id, { lock: true });
    if (pub.isAccessTest) throw new ValidationError('An access test cannot be edited.');
    if (!EDITABLE_STATUSES.includes(pub.status)) {
      throw new BlockedError('not_editable', pub.status === 'scheduled' ? 'Cancel the scheduled post before editing it.' : `A ${pub.status.replace('_', ' ')} publication cannot be edited.`);
    }
    const next: Publication = {
      ...pub,
      postText: patch.postText ?? pub.postText,
      title: patch.title ?? pub.title,
      scheduledAt: patch.scheduledAt === undefined ? pub.scheduledAt : patch.scheduledAt,
      platformOptions: (patch.platformOptions as Record<string, unknown> | undefined) ?? pub.platformOptions,
      disclosure: patch.disclosure ? { ...pub.disclosure, ...patch.disclosure } : pub.disclosure,
    };
    if (pub.mode === 'scheduled') checkScheduledAt(next.scheduledAt, ctx.now());
    const hash = hashOf(next, render.renderHash!);
    if (hash === pub.contentHash) return { publication: pub, changed: false };

    const changedFields = (['postText', 'title', 'scheduledAt', 'platformOptions', 'disclosure'] as const).filter(
      (k) => JSON.stringify(next[k]) !== JSON.stringify(pub[k]),
    );
    const [updated] = await tx
      .update(publications)
      .set({
        postText: next.postText,
        title: next.title,
        scheduledAt: next.scheduledAt,
        platformOptions: next.platformOptions,
        disclosure: next.disclosure,
        contentHash: hash,
        status: 'awaiting_approval',
        approvalId: null,
        updatedAt: ctx.now(),
      })
      .where(eq(publications.id, pub.id))
      .returning();
    await expireApprovals(ctx, PUBLICATION_SUBJECT, pub.id, `Edited: ${changedFields.join(', ')}`, { workflow: 'distribution' });
    const account = pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null;
    const link = pub.linkId ? await getLink(ctx, pub.linkId) : null;
    const productId = await productIdOf(ctx, pub);
    await requestApproval(ctx, {
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      contentHash: hash,
      binding: bindingOf(updated!, render.renderHash!, link, account),
      costMinor: 0,
      workflow: 'distribution',
      attention: {
        title: `Approve the edited ${CHANNEL_LABEL[pub.channel]} post`,
        body: `Changed: ${changedFields.join(', ')}. The earlier approval no longer applies.`,
        actionLabel: 'Review publication',
        actionHref: `/app/publish/${pub.id}`,
        campaignId: pub.campaignId,
        productId,
      },
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.edited',
      summary: `Publication edited (${changedFields.join(', ')}); the approval expired and a fresh one was requested.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { changedFields, previousHash: pub.contentHash, contentHash: hash },
      campaignId: pub.campaignId,
      productId,
    });
    return { publication: updated!, changed: true };
  });
}

async function currentRender(ctx: Ctx, publicationId: string): Promise<Render> {
  const pub = await requirePublication(ctx, publicationId);
  const render = await getRender(ctx, pub.renderId);
  if (!render || !render.renderHash) throw new NotFoundError('Render');
  return render;
}

/**
 * The release job of a `queued` publication ended (cancelled by a pause or a person, or failed)
 * before anything was handed to Upload-Post: move it back to `approved`, so it can be released
 * again deliberately (W3) or edited. Its idempotency key is unchanged, so a later release can
 * never post twice. A publication already sending is left to reconciliation.
 */
export async function reopenUnsentRelease(ctx: Ctx, job: Pick<Job, 'payload' | 'status' | 'error'>): Promise<void> {
  const id = typeof job.payload.publicationId === 'string' ? job.payload.publicationId : '';
  const pub = id ? await loadPublication(ctx, id) : null;
  if (!pub || pub.isAccessTest || pub.status !== 'queued' || pub.providerResult.sent) return;
  await ctx.db(async () => {
    const reopened = await patchPublication(ctx, pub.id, { status: 'approved' }, { status: 'queued' });
    if (!reopened) return;
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.release_stopped',
      summary: `The release was stopped before anything was sent (${job.status === 'cancelled' ? 'cancelled' : (job.error ?? 'failed')}). The publication is approved again; release it when ready.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
    });
  });
}

/**
 * The render is stale when it is no longer the creative's latest approved render (withdrawn
 * after a price correction, or replaced). Holds the publication and returns the reason.
 */
export async function staleRenderReason(ctx: Ctx, pub: Publication): Promise<string | null> {
  const latest = await latestApprovedRender(ctx, pub.creativeId);
  if (latest && latest.render.id === pub.renderId) return null;
  return latest
    ? 'A newer approved video replaced the one this post was prepared with. Prepare a new post from it.'
    : 'The video this post was prepared with is no longer approved (its script or evidence changed).';
}

export async function holdStale(ctx: Ctx, pub: Publication, reason: string): Promise<void> {
  await placeHold(ctx, {
    subjectType: PUBLICATION_SUBJECT,
    subjectId: pub.id,
    reasonCode: 'stale_render',
    reason,
    detail: { renderId: pub.renderId },
    workflow: 'distribution',
  });
}

/* ───────────── approve ───────────── */

export async function approvePublication(ctx: Ctx, id: string, note?: string): Promise<Publication> {
  requireRole(ctx, 'owner');
  const pub = await requirePublication(ctx, id);
  if (pub.isAccessTest) throw new ValidationError('An access test needs no approval.');
  if (pub.status === 'approved') return pub;
  if (pub.status !== 'awaiting_approval') {
    throw new BlockedError(pub.status === 'on_hold' ? 'held' : 'not_awaiting_approval', pub.status === 'on_hold' ? 'This publication is on hold. Resolve the hold first.' : `This publication is ${pub.status.replace('_', ' ')}.`);
  }
  const render = await getRender(ctx, pub.renderId);
  if (!render?.renderHash) throw new NotFoundError('Render');
  if (hashOf(pub, render.renderHash) !== pub.contentHash) throw new ConflictError('The publication changed while it was open. Reload it and review again.');
  const stale = await staleRenderReason(ctx, pub);
  if (stale) {
    await holdStale(ctx, pub, stale);
    throw new BlockedError('stale_render', stale);
  }
  assertDisclosureOk(await disclosureChecks(ctx, pub, render));
  if (pub.mode !== 'export') assertCanPostTo(pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null, pub.channel, pub.mode);

  const productId = await productIdOf(ctx, pub);
  return ctx.db(async () => {
    // Lock the row and compare again: an edit committed since the read above changed the hash,
    // and an approval must never be recorded against text the owner did not see (D3).
    const current = await requirePublication(ctx, pub.id, { lock: true });
    if (current.contentHash !== pub.contentHash || current.status !== 'awaiting_approval') {
      throw new ConflictError('The publication changed while it was being approved. Reload it and review again.');
    }
    const request = await requestApproval(ctx, {
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      contentHash: pub.contentHash,
      binding: { contentHash: pub.contentHash },
      costMinor: 0,
      workflow: 'distribution',
    });
    const approval = request.status === 'approved' ? request : await decideApproval(ctx, request.id, 'approved', note, { workflow: 'distribution' });
    const updated = await patchPublication(ctx, pub.id, { status: 'approved', approvalId: approval.id }, { status: 'awaiting_approval' });
    if (!updated) throw new ConflictError('The publication changed while it was being approved. Reload it.');
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.approved',
      summary: `${modeWords(pub)} approved for this exact text, video, account, link, time and disclosure.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { approvalId: approval.id, contentHash: pub.contentHash },
      campaignId: pub.campaignId,
      productId,
    });
    return updated;
  });
}

/* ───────────── release (the request; the job does the sending) ───────────── */

export async function releasePublication(ctx: Ctx, id: string): Promise<Publication> {
  requireRole(ctx, 'editor');
  let pub = await requirePublication(ctx, id);
  if (pub.isAccessTest) throw new ValidationError('An access test is released when it is started.');
  if (pub.status === 'queued') {
    // Queued, but its release job already ended without sending (e.g. cancelled by a pause).
    const job = await getJobByTaskKey(ctx, `publication.release:${pub.id}:${Number(pub.providerResult.releaseSeq ?? 0)}`);
    if (job && (job.status === 'cancelled' || job.status === 'failed')) {
      await reopenUnsentRelease(ctx, job);
      pub = await requirePublication(ctx, id);
    }
  }
  if (['queued', 'publishing', 'scheduled', 'published', 'exported', 'verified'].includes(pub.status)) return pub;
  if (pub.status !== 'approved') {
    throw new BlockedError(
      pub.status === 'on_hold' ? 'held' : 'not_approved',
      pub.status === 'on_hold' ? 'This publication is on hold. Resolve the hold first.' : 'Approve this publication before releasing it.',
    );
  }
  await assertNotPaused(ctx, 'marketing');
  await assertNotHeld(ctx, PUBLICATION_SUBJECT, pub.id);
  const approval = await getValidApproval(ctx, PUBLICATION_SUBJECT, pub.id, pub.contentHash);
  if (!approval) throw new BlockedError('not_approved', 'The approval does not cover this version. Ask for a fresh approval.');
  if (pub.mode !== 'export') {
    assertCanPostTo(pub.connectedAccountId ? await getAccountRow(ctx, pub.connectedAccountId) : null, pub.channel, pub.mode);
    if (pub.mode === 'scheduled' && (!pub.scheduledAt || pub.scheduledAt.getTime() < ctx.now().getTime() + 2 * 60_000)) {
      throw new BlockedError('too_late', 'The scheduled time is too close or has passed. Edit the time; the edit needs a fresh approval.');
    }
  }
  const productId = await productIdOf(ctx, pub);

  return ctx.db(async () => {
    if (pub.mode === 'export') {
      const updated = await patchPublication(ctx, pub.id, { status: 'exported' }, { status: 'approved' });
      if (!updated) throw new ConflictError('The publication changed while it was being released. Reload it.');
      await logActivity(ctx, {
        workflow: 'distribution',
        action: 'publication.exported',
        summary: `Export released for ${CHANNEL_LABEL[pub.channel]}. It stays “exported” until someone checks the live post and records its link.`,
        subjectType: PUBLICATION_SUBJECT,
        subjectId: pub.id,
        campaignId: pub.campaignId,
        productId,
      });
      return updated;
    }
    const seq = Number(pub.providerResult.releaseSeq ?? 0) + 1;
    const updated = await mergeProviderResult(ctx, pub.id, { releaseSeq: seq }, { status: 'queued' }, { status: ['approved'] });
    if (!updated) return requirePublication(ctx, pub.id);
    await enqueueJob(ctx, {
      type: 'publication.release',
      taskKey: `publication.release:${pub.id}:${seq}`,
      payload: { publicationId: pub.id, campaignId: pub.campaignId, ...(productId ? { productId } : {}) },
      subject: { type: PUBLICATION_SUBJECT, id: pub.id },
      maxAttempts: 5,
    });
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.release_requested',
      summary: `${modeWords(pub)} queued for release through Upload-Post. Nothing is re-sent if the provider does not answer: the studio looks for the post first.`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      campaignId: pub.campaignId,
      productId,
    });
    return updated;
  });
}

/* ───────────── exported → verified (D3) ───────────── */

export async function markExportVerified(ctx: Ctx, id: string, input: { postUrl: string; note?: string }): Promise<Publication> {
  requireRole(ctx, 'editor');
  const url = httpUrlOrNull(input.postUrl);
  if (!url) throw new ValidationError('Paste the link of the live post (it starts with https://).', { fieldErrors: { postUrl: ['Paste the post link.'] } });
  const pub = await requirePublication(ctx, id);
  if (pub.status === 'verified') return pub;
  if (!['exported', 'published'].includes(pub.status)) throw new BlockedError('not_exported', 'Only an exported or published post can be marked as verified.');
  const productId = await productIdOf(ctx, pub);
  return ctx.db(async () => {
    const updated = await patchPublication(
      ctx,
      pub.id,
      { status: 'verified', platformUrl: url, verifiedAt: ctx.now(), verifiedBy: actorLabel(ctx), publishedAt: pub.publishedAt ?? ctx.now() },
      { status: ['exported', 'published'] },
    );
    if (!updated) throw new ConflictError('The publication changed. Reload it.');
    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
    await resolveAttention(ctx, `publication_inbox:${pub.id}`);
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.verified',
      summary: `Live post checked and recorded${input.note ? `: ${input.note.slice(0, 200)}` : '.'}`,
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { postUrl: url },
      campaignId: pub.campaignId,
      productId,
    });
    return updated;
  });
}

/* ───────────── unclear → a person decides (F5) ───────────── */

/** Where an unclear publication can be: `unclear`, or `on_hold` while its outcome_unclear hold is active. */
export const UNCLEAR_STATUSES: readonly PublicationStatus[] = ['unclear', 'on_hold'];

/** An unclear outcome is decided once: by a person, or by the provider reporting the post later. */
function assertUnclearOpen(pub: Publication): void {
  if (!pub.providerResult.unclear) throw new BlockedError('not_unclear', 'This publication is not waiting for a review of an unclear outcome.');
  if (pub.providerResult.unclearResolved || !UNCLEAR_STATUSES.includes(pub.status)) {
    throw new ConflictError('This unclear outcome was already resolved. Reload the publication to see the decision.');
  }
}

export async function resolveUnclearPublication(
  ctx: Ctx,
  id: string,
  input: { outcome: 'posted' | 'not_posted'; postUrl?: string | null; note?: string | null },
): Promise<Publication> {
  requireRole(ctx, 'owner');
  const pub = await requirePublication(ctx, id);
  assertUnclearOpen(pub);
  const url = input.postUrl ? httpUrlOrNull(input.postUrl) : null;
  if (input.outcome === 'posted' && !url) throw new ValidationError('Paste the link of the post you found.', { fieldErrors: { postUrl: ['Paste the post link.'] } });
  const productId = await productIdOf(ctx, pub);
  return ctx.db(async () => {
    // Lock and look again: two people (or a resubmitted form) must not record two decisions.
    assertUnclearOpen(await requirePublication(ctx, pub.id, { lock: true }));
    await releaseHolds(ctx, { subjectType: PUBLICATION_SUBJECT, subjectId: pub.id, reasonCode: 'outcome_unclear' }, 'A person checked the account.', { workflow: 'distribution' });
    const patch =
      input.outcome === 'posted'
        ? { status: 'verified' as const, platformUrl: url, verifiedAt: ctx.now(), verifiedBy: actorLabel(ctx), publishedAt: ctx.now() }
        : { status: 'failed' as const, lastError: 'Checked by a person: the post does not exist. Prepare a new publication to try again.' };
    const updated = await mergeProviderResult(
      ctx,
      pub.id,
      { unclearResolved: { at: ctx.now().toISOString(), by: actorLabel(ctx), outcome: input.outcome } },
      patch,
      { status: UNCLEAR_STATUSES },
    );
    if (!updated) throw new ConflictError('The publication changed while it was being reviewed. Reload it.');
    await setDependencies(ctx, { dependentType: PUBLICATION_SUBJECT, dependentId: pub.id }, []);
    await resolveAttention(ctx, `publication_unclear:${pub.id}`);
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'publication.unclear_resolved',
      summary:
        input.outcome === 'posted'
          ? 'A person found the post on the account and recorded its link.'
          : 'A person confirmed the post does not exist. Nothing is re-sent automatically.',
      subjectType: PUBLICATION_SUBJECT,
      subjectId: pub.id,
      detail: { outcome: input.outcome, note: input.note?.slice(0, 300) ?? null },
      campaignId: pub.campaignId,
      productId,
    });
    return updated!;
  });
}

/* ───────────── reads for pages ───────────── */

export interface PublicationSummary extends Publication {
  creative: CreativeLabel | null;
  accountLabel: string | null;
  unclear: boolean;
  holdReasons: string[];
}

export interface PublicationFilters {
  status?: PublicationStatus;
  campaignId?: string;
  creativeId?: string;
  includeAccessTests?: boolean;
  limit?: number;
}

export async function listPublications(ctx: Ctx, filters: PublicationFilters = {}): Promise<PublicationSummary[]> {
  requireRole(ctx, 'viewer');
  const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 100)), 500);
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(publications)
      .where(
        and(
          eq(publications.workspaceId, ctx.workspaceId),
          ...(filters.status ? [eq(publications.status, filters.status)] : []),
          ...(filters.campaignId ? [eq(publications.campaignId, filters.campaignId)] : []),
          ...(filters.creativeId ? [eq(publications.creativeId, filters.creativeId)] : []),
          ...(filters.includeAccessTests ? [] : [eq(publications.isAccessTest, false)]),
        ),
      )
      .orderBy(desc(publications.createdAt), desc(publications.id))
      .limit(limit),
  );
  const labels = await readCreativeLabels(ctx, rows.map((r) => r.creativeId));
  const accountIds = [...new Set(rows.map((r) => r.connectedAccountId).filter((v): v is string => Boolean(v)))];
  const accounts = new Map<string, string>();
  for (const accountId of accountIds) {
    const row = await getAccountRow(ctx, accountId);
    if (row) accounts.set(accountId, row.label);
  }
  const heldIds = rows.filter((r) => r.status === 'on_hold').map((r) => r.id);
  const holdsBy = new Map<string, string[]>();
  for (const pid of heldIds) holdsBy.set(pid, (await activeHolds(ctx, PUBLICATION_SUBJECT, pid)).map((h) => h.reason));
  return rows.map((r) => ({
    ...r,
    creative: labels.get(r.creativeId) ?? null,
    accountLabel: r.connectedAccountId ? (accounts.get(r.connectedAccountId) ?? null) : null,
    unclear: Boolean(r.providerResult.unclear) && !r.providerResult.unclearResolved,
    holdReasons: holdsBy.get(r.id) ?? [],
  }));
}

export interface PublicationDetail {
  publication: Publication;
  creative: CreativeLabel | null;
  account: AccountView | null;
  link: Link | null;
  render: Render | null;
  rule: ChannelRule;
  approvals: Approval[];
  /** True when an approval covers the current content hash. */
  approvalValid: boolean;
  disclosure: DisclosureCheck[];
  holds: Hold[];
  activity: ActivityEntry[];
  metrics: PlatformMetric[];
  replies: ReplyDraft[];
  unclear: boolean;
}

export async function getPublication(ctx: Ctx, id: string): Promise<PublicationDetail | null> {
  requireRole(ctx, 'viewer');
  const pub = await loadPublication(ctx, id);
  if (!pub) return null;
  const [labels, accountRow, link, render] = await Promise.all([
    readCreativeLabels(ctx, [pub.creativeId]),
    pub.connectedAccountId ? getAccountRow(ctx, pub.connectedAccountId) : Promise.resolve(null),
    pub.linkId ? getLink(ctx, pub.linkId) : Promise.resolve(null),
    getRender(ctx, pub.renderId),
  ]);
  const approvals = await listApprovals(ctx, { subject: { type: PUBLICATION_SUBJECT, id: pub.id }, limit: 20 });
  const approvalValid = Boolean(await getValidApproval(ctx, PUBLICATION_SUBJECT, pub.id, pub.contentHash));
  const metrics = await ctx.db((tx) =>
    tx
      .select()
      .from(platformMetrics)
      .where(and(eq(platformMetrics.workspaceId, ctx.workspaceId), eq(platformMetrics.publicationId, pub.id)))
      .orderBy(desc(platformMetrics.capturedAt))
      .limit(20),
  );
  const replies = await ctx.db((tx) =>
    tx
      .select()
      .from(replyDrafts)
      .where(and(eq(replyDrafts.workspaceId, ctx.workspaceId), eq(replyDrafts.publicationId, pub.id), ne(replyDrafts.status, 'discarded')))
      .orderBy(desc(replyDrafts.createdAt))
      .limit(20),
  );
  return {
    publication: pub,
    creative: labels.get(pub.creativeId) ?? null,
    account: accountRow ? toAccountView(accountRow) : null,
    link,
    render,
    rule: CHANNEL_RULES[pub.channel],
    approvals,
    approvalValid,
    disclosure: await disclosureChecks(ctx, pub, render),
    holds: await activeHolds(ctx, PUBLICATION_SUBJECT, pub.id),
    activity: await listActivity(ctx, { subject: { type: PUBLICATION_SUBJECT, id: pub.id }, limit: 50 }),
    metrics,
    replies,
    unclear: Boolean(pub.providerResult.unclear) && !pub.providerResult.unclearResolved,
  };
}

/** What the "prepare a post" form can offer: creatives with an approved render, and connected accounts. */
export async function publicationFormOptions(
  ctx: Ctx,
): Promise<{ creatives: { id: string; label: string; renderId: string }[]; accounts: AccountView[] }> {
  requireRole(ctx, 'viewer');
  const all = await listCreatives(ctx);
  const labels = await readCreativeLabels(ctx, all.map((c) => c.id));
  const creatives: { id: string; label: string; renderId: string }[] = [];
  for (const c of all) {
    const approved = await latestApprovedRender(ctx, c.id);
    if (!approved) continue;
    const l = labels.get(c.id);
    creatives.push({ id: c.id, renderId: approved.render.id, label: `${l?.campaignCode ? `${l.campaignCode} ` : ''}${c.code} · ${c.title}` });
  }
  return { creatives, accounts: (await listAccounts(ctx)).filter((a) => a.status === 'connected') };
}

/**
 * A `datetime-local` value ("2026-12-18T09:30") read in the workspace time zone, as an instant.
 * Null when it is not a valid local date and time.
 */
export function parseLocalDateTime(value: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = 'UTC';
  }
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const localOf = (t: number) => {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  };
  let guess = wanted;
  for (let i = 0; i < 3; i++) guess += wanted - localOf(guess);
  return Number.isNaN(guess) ? null : new Date(guess);
}

/** Raised for the pages: the holds of one publication (re-exported for actions). */
export async function publicationHolds(ctx: Ctx, id: string): Promise<Hold[]> {
  requireRole(ctx, 'viewer');
  return activeHolds(ctx, PUBLICATION_SUBJECT, id);
}

export { isPublishPlatform };
