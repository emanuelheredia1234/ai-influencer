/**
 * Tracked links (REQUIREMENTS A1, A3): one /go/<slug> redirect per distinct clickable
 * placement. Links carry opaque IDs only; destinations are verified when the link is made.
 */
import { and, desc, eq, inArray, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import { withSystem } from '@/db/client';
import { clicks, landingPages, links, workspaces } from '@/db/schema';
import type { UtmFields } from '@/db/types';
import { BlockedError, ConflictError, NotFoundError, ValidationError, isAppError } from '@/lib/errors';
import { newId, slugify } from '@/lib/ids';
import { actorLabel, logActivity, requireRole, type Ctx } from '@/server/core';
import { safeFetch, validateUrl } from '@/server/media';
import { readCampaign, readCreative, readProduct, readPublication } from './external-reads';
import { assertOpaqueUtm, opaqueCode, personalQueryParams } from './utm';

export type Link = typeof links.$inferSelect;
export type LinkKind = Link['kind'];

export type LinkDestination = { kind: 'landing_page'; landingPageId: string } | { kind: 'external'; url: string };

export interface DestinationCheck {
  ok: boolean;
  checkedAt: string;
  status?: number;
  finalUrl?: string;
  note?: string;
}

export interface CreateLinkInput {
  campaignId?: string | null;
  creativeId?: string | null;
  publicationId?: string | null;
  /** Placement code shown in traces, e.g. P1. */
  placementCode: string;
  destination: LinkDestination;
  kind?: LinkKind;
  /** Missing fields are filled from the campaign, creative and channel codes. */
  utm?: Partial<UtmFields>;
  /** Short public slug, e.g. mm-b03. Generated from product, campaign and creative codes when absent. */
  slug?: string | null;
  channel?: string | null;
  /**
   * Result of a network check of an external destination (see `checkExternalDestination`),
   * made by the caller outside any transaction. A failed check refuses the link.
   */
  destinationCheck?: DestinationCheck | null;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const PLACEMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;

const inputSchema = z.object({
  campaignId: z.string().min(1).max(64).nullish(),
  creativeId: z.string().min(1).max(64).nullish(),
  publicationId: z.string().min(1).max(64).nullish(),
  placementCode: z.string().trim().regex(PLACEMENT_RE, 'Use a short placement code such as P1 (letters, digits, - and _).'),
  destination: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('landing_page'), landingPageId: z.string().min(1).max(64) }),
    z.object({ kind: z.literal('external'), url: z.string().trim().min(1).max(2000) }),
  ]),
  kind: z.enum(['placement', 'profile_shared', 'test']).default('placement'),
  utm: z
    .object({
      source: z.string().trim().max(64).optional(),
      medium: z.string().trim().max(64).optional(),
      campaign: z.string().trim().max(64).optional(),
      content: z.string().trim().max(64).optional(),
    })
    .partial()
    .default({}),
  slug: z.string().trim().toLowerCase().max(48).nullish(),
  channel: z.string().trim().max(32).nullish(),
  destinationCheck: z
    .object({
      ok: z.boolean(),
      checkedAt: z.string(),
      status: z.number().int().optional(),
      finalUrl: z.string().optional(),
      note: z.string().optional(),
    })
    .nullish(),
});

/**
 * Check an external destination's address without fetching it: http(s), public host, standard
 * port, no credentials, no personal data in the query. Throws BlockedError('invalid_destination').
 */
export function assertValidExternalDestination(raw: string): URL {
  let url: URL;
  try {
    url = validateUrl(raw);
  } catch (error) {
    const reason = isAppError(error) ? error.message : 'That is not a valid web address.';
    throw new BlockedError('invalid_destination', `Invalid destination: ${reason}`, { url: raw.slice(0, 200) });
  }
  const personal = personalQueryParams(url);
  if (personal.length > 0) {
    throw new BlockedError(
      'invalid_destination',
      `Invalid destination: the address carries personal data (${personal.join(', ')}). Links may carry opaque codes only.`,
    );
  }
  if (url.hash && /@/.test(url.hash)) {
    throw new BlockedError('invalid_destination', 'Invalid destination: the address carries personal data after "#".');
  }
  return url;
}

/**
 * Open an external destination once (safe fetch: public addresses only, every redirect hop
 * re-checked) and report what answered. Call it outside any transaction; pass the result to
 * `createLink` as `destinationCheck`.
 */
export async function checkExternalDestination(
  raw: string,
  opts: { now: Date; allowHosts?: readonly string[]; fetcher?: typeof safeFetch },
): Promise<DestinationCheck> {
  assertValidExternalDestination(raw);
  const fetcher = opts.fetcher ?? safeFetch;
  try {
    const result = await fetcher(raw, { allowHosts: opts.allowHosts, timeoutMs: 8_000, maxBytes: 512 * 1024 });
    return { ok: result.status < 400, checkedAt: opts.now.toISOString(), status: result.status, finalUrl: result.finalUrl };
  } catch (error) {
    return { ok: false, checkedAt: opts.now.toISOString(), note: isAppError(error) ? error.message : 'The page could not be opened.' };
  }
}

function initials(name: string): string {
  const words = slugify(name, 48).split('-').filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0]!.slice(0, 4);
  return words
    .slice(0, 3)
    .map((w) => w[0])
    .join('');
}

/** "mm-b03": product initials (or campaign code) + creative code (or placement code). */
export function proposeSlug(parts: { productName?: string | null; campaignCode?: string | null; creativeCode?: string | null; placementCode: string }): string {
  // `slugify` turns an empty input into "item", so empty parts are skipped before it runs.
  const head = (parts.productName ? initials(parts.productName) : '') || (parts.campaignCode ? slugify(parts.campaignCode, 12) : '') || 'go';
  const tail = slugify(parts.creativeCode || parts.placementCode, 16);
  return slugify(`${head}-${tail}`, 40);
}

/** Create a tracked link. Editors and owners. */
export async function createLink(ctx: Ctx, raw: CreateLinkInput): Promise<Link> {
  requireRole(ctx, 'editor');
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ValidationError(issue?.message ?? 'Check the link details.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
  }
  const input = parsed.data;

  if (input.kind === 'profile_shared' && input.creativeId) {
    throw new ValidationError('A shared profile link belongs to the account or campaign, not to one video. Leave the creative empty.');
  }
  if (input.slug && !SLUG_RE.test(input.slug)) {
    throw new ValidationError('The short address may use lowercase letters, digits and hyphens (2 to 48 characters).', {
      fieldErrors: { slug: ['Use lowercase letters, digits and hyphens.'] },
    });
  }

  let destinationUrl: string | null = null;
  if (input.destination.kind === 'external') {
    destinationUrl = assertValidExternalDestination(input.destination.url).toString();
    if (input.destinationCheck && !input.destinationCheck.ok) {
      throw new BlockedError(
        'invalid_destination',
        `Invalid destination: the page did not open (${input.destinationCheck.note ?? `status ${input.destinationCheck.status ?? 'unknown'}`}).`,
      );
    }
  }

  return ctx.db(async (tx) => {
    let campaign: Awaited<ReturnType<typeof readCampaign>> = null;
    let creative: Awaited<ReturnType<typeof readCreative>> = null;
    let publicationId: string | null = null;
    let campaignId = input.campaignId ?? null;
    let creativeId = input.creativeId ?? null;
    let channel = input.channel ?? null;

    if (input.publicationId) {
      const publication = await readPublication(tx, ctx.workspaceId, input.publicationId);
      if (!publication) throw new NotFoundError('Publication');
      publicationId = publication.id;
      campaignId ??= publication.campaignId;
      if (input.kind !== 'profile_shared') creativeId ??= publication.creativeId;
      channel ??= publication.channel;
    }
    if (creativeId) {
      creative = await readCreative(tx, ctx.workspaceId, creativeId);
      if (!creative) throw new NotFoundError('Creative');
      if (campaignId && creative.campaignId !== campaignId) throw new ValidationError('That creative belongs to another campaign.');
      campaignId ??= creative.campaignId;
    }
    if (campaignId) {
      campaign = await readCampaign(tx, ctx.workspaceId, campaignId);
      if (!campaign) throw new NotFoundError('Campaign');
    }

    let landingPageId: string | null = null;
    if (input.destination.kind === 'landing_page') {
      const [page] = await tx
        .select({ id: landingPages.id, status: landingPages.status })
        .from(landingPages)
        .where(and(eq(landingPages.id, input.destination.landingPageId), eq(landingPages.workspaceId, ctx.workspaceId)))
        .limit(1);
      if (!page || page.status === 'archived') {
        throw new BlockedError('invalid_destination', 'Invalid destination: that landing page does not exist in this workspace.');
      }
      landingPageId = page.id;
    }

    const utm = assertOpaqueUtm({
      source: input.utm.source || opaqueCode(channel ?? 'direct') || 'direct',
      medium: input.utm.medium || (input.kind === 'profile_shared' ? 'profile' : channel === 'email' ? 'email' : 'social'),
      campaign: input.utm.campaign || opaqueCode(campaign?.code ?? 'none'),
      content: input.utm.content || opaqueCode([creative?.code, input.placementCode].filter(Boolean).join('-')) || undefined,
    });

    // Short code for traces: L1, L2, … within the workspace. Links created at the same moment
    // take turns (a transaction-scoped lock per workspace), so each gets its own number; the next
    // number follows the highest one in use, so it stays unique even if a row is ever removed.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`traffic:link_code:${ctx.workspaceId}`}, 0))`);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`coalesce(max(case when ${links.code} ~ '^L[0-9]{1,9}$' then substring(${links.code} from 2)::int end), 0)` })
      .from(links)
      .where(eq(links.workspaceId, ctx.workspaceId));
    const code = `L${Number(n) + 1}`;

    const product = campaign ? await readProduct(tx, ctx.workspaceId, campaign.productId) : null;
    const base =
      input.slug ??
      proposeSlug({ productName: product?.name, campaignCode: campaign?.code, creativeCode: creative?.code, placementCode: input.placementCode });

    const values = {
      workspaceId: ctx.workspaceId,
      code,
      campaignId,
      creativeId: input.kind === 'profile_shared' ? null : creativeId,
      presenterId: input.kind === 'profile_shared' ? null : (creative?.presenterId ?? null),
      publicationId,
      channel,
      placement: input.placementCode,
      kind: input.kind,
      destinationKind: input.destination.kind,
      landingPageId,
      destinationUrl,
      utm,
      status: 'active' as const,
      destinationCheck: input.destinationCheck ?? null,
      isDemo: ctx.workspace.isDemo,
      createdBy: actorLabel(ctx),
      createdAt: ctx.now(),
    };

    // Insert-or-try-next: the slug is globally unique. A given slug is never altered.
    let created: Link | undefined;
    for (let attempt = 0; attempt < 50 && !created; attempt++) {
      const slug = attempt === 0 ? base : `${base.slice(0, 44)}-${attempt + 1}`;
      [created] = await tx
        .insert(links)
        .values({ id: newId('link'), slug, ...values })
        .onConflictDoNothing({ target: links.slug })
        .returning();
      if (!created && input.slug) throw new ConflictError(`The address /go/${input.slug} is already taken. Choose another.`);
    }
    if (!created) throw new ConflictError('Could not find a free short address. Enter one yourself.');

    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'link.created',
      subjectType: 'link',
      subjectId: created.id,
      summary: `Created tracked link /go/${created.slug} (${created.code}, placement ${created.placement}).`,
      detail: { kind: created.kind, destinationKind: created.destinationKind, creativeId: created.creativeId },
      campaignId: created.campaignId,
      productId: campaign?.productId ?? null,
    });
    return created;
  });
}

/** Public lookup for the redirect: a link by its slug, in any workspace. */
export async function getLinkBySlug(
  slug: string,
): Promise<(Link & { landingPageSlug: string | null; landingPageStatus: string | null; workspaceIsDemo: boolean }) | null> {
  const clean = slug.toLowerCase();
  if (!SLUG_RE.test(clean)) return null;
  return withSystem(async (tx) => {
    const [row] = await tx
      .select({ link: links, landingPageSlug: landingPages.slug, landingPageStatus: landingPages.status, workspaceIsDemo: workspaces.isDemo })
      .from(links)
      .innerJoin(workspaces, eq(workspaces.id, links.workspaceId))
      .leftJoin(landingPages, and(eq(landingPages.id, links.landingPageId), eq(landingPages.workspaceId, links.workspaceId)))
      .where(eq(links.slug, clean))
      .limit(1);
    return row
      ? { ...row.link, landingPageSlug: row.landingPageSlug, landingPageStatus: row.landingPageStatus, workspaceIsDemo: row.workspaceIsDemo }
      : null;
  });
}

export async function getLink(ctx: Ctx, linkId: string): Promise<Link | null> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(links)
      .where(and(eq(links.id, linkId), eq(links.workspaceId, ctx.workspaceId)))
      .limit(1),
  );
  return row ?? null;
}

export interface LinkFilters {
  campaignId?: string;
  creativeId?: string;
  status?: Link['status'];
  limit?: number;
}

export interface LinkSummary extends Link {
  /** Human clicks (bots, previews, prefetches and tests filtered out). */
  clicks: number;
  /** Requests that were filtered out of `clicks`. */
  filteredClicks: number;
  lastClickAt: Date | null;
}

/** Links of the workspace, newest first, with their filtered click counts. */
export async function listLinks(ctx: Ctx, filters: LinkFilters = {}): Promise<LinkSummary[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const conditions = [eq(links.workspaceId, ctx.workspaceId)];
    if (filters.campaignId) conditions.push(eq(links.campaignId, filters.campaignId));
    if (filters.creativeId) conditions.push(eq(links.creativeId, filters.creativeId));
    if (filters.status) conditions.push(eq(links.status, filters.status));
    const rows = await tx
      .select()
      .from(links)
      .where(and(...conditions))
      .orderBy(desc(links.createdAt), desc(links.id))
      .limit(Math.min(Math.max(filters.limit ?? 200, 1), 1000));
    if (rows.length === 0) return [];
    const stats = await tx
      .select({
        linkId: clicks.linkId,
        human: sql<number>`count(*) filter (where ${clicks.classification} = 'human')`.mapWith(Number),
        filtered: sql<number>`count(*) filter (where ${clicks.classification} <> 'human')`.mapWith(Number),
        last: max(clicks.occurredAt),
      })
      .from(clicks)
      .where(
        and(
          eq(clicks.workspaceId, ctx.workspaceId),
          inArray(
            clicks.linkId,
            rows.map((r) => r.id),
          ),
        ),
      )
      .groupBy(clicks.linkId);
    const byLink = new Map(stats.map((s) => [s.linkId, s]));
    return rows.map((row) => {
      const s = byLink.get(row.id);
      return { ...row, clicks: s?.human ?? 0, filteredClicks: s?.filtered ?? 0, lastClickAt: s?.last ? new Date(s.last) : null };
    });
  });
}

/** Disable or re-enable a link. A disabled link stops redirecting. Editors and owners. */
export async function setLinkEnabled(ctx: Ctx, linkId: string, enabled: boolean): Promise<Link> {
  requireRole(ctx, 'editor');
  return ctx.db(async (tx) => {
    const mine = and(eq(links.id, linkId), eq(links.workspaceId, ctx.workspaceId));
    const [before] = await tx.select().from(links).where(mine).limit(1).for('update');
    if (!before) throw new NotFoundError('Link');
    if (before.status === 'on_hold') {
      throw new BlockedError('held', 'This link is on hold. Resolve the hold before changing it.');
    }
    const status = enabled ? 'active' : 'disabled';
    if (before.status === status) return before;
    const [after] = await tx.update(links).set({ status }).where(mine).returning();
    await logActivity(ctx, {
      workflow: 'distribution',
      action: enabled ? 'link.enabled' : 'link.disabled',
      subjectType: 'link',
      subjectId: before.id,
      summary: enabled ? `Re-enabled /go/${before.slug}.` : `Disabled /go/${before.slug}; it no longer redirects.`,
      campaignId: before.campaignId,
    });
    return after!;
  });
}
