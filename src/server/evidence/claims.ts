/**
 * The claim register (REQUIREMENTS E5, P5, W2). The model proposes statements; code decides
 * the disposition with the rules of ARCHITECTURE §8, and the owner approves, rejects or
 * restricts. Only `isClaimUsable` claims may appear in copy.
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { claimEvidence, claims, offerVersions, rightsGrants } from '@/db/schema';
import type { ClaimDisposition, ClaimKind, FieldEvidence } from '@/db/types';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { actorLabel, holdDependents, logActivity, releaseHolds, requireRole, type Ctx } from '@/server/core';
import { generateJson, type LlmDocument } from '@/server/providers/llm';
import { detectPrices } from '@/server/media';
import { checkEvidenceList, ClaimsExtractionSchema, type EvidenceSource, type SegmentIndex } from './extraction';
import { segmentsByVersion } from './sources';
import { squash, type Claim, type ClaimEvidenceRow, type OfferVersion, type Product } from './types';

/* ───────────── the rules ───────────── */

export interface ClaimFacts {
  kind: ClaimKind;
  /** Evidence that checked out against the stored segments. */
  evidence: { roles: string[] };
  /** Presenters in this studio are fictional AI hosts; kept as a flag for clarity. */
  fictionalPresenter: boolean;
  /** An active testimonial rights grant exists for the product. */
  verifiedTestimonial: boolean;
  /** The offer's price copy is suppressed by an open conflict. */
  priceSuppressed: boolean;
  suggested: ClaimDisposition;
  suggestedNote: string | null;
  rewriteText: string | null;
  productName: string;
}

export interface ClaimDecision {
  disposition: ClaimDisposition;
  dispositionNote: string;
  rewriteText: string | null;
  evidenceStatus: Claim['evidenceStatus'];
  reviewStatus: Claim['reviewStatus'];
}

/**
 * Code rules, not model judgment (ARCHITECTURE §8):
 * - an outcome claim without customer or study evidence is removed;
 * - personal experience voiced by a fictional presenter is rewritten as a demonstration;
 * - a testimonial is rejected unless verified;
 * - other statements are usable only with evidence from the product's sources.
 */
export function classifyClaim(f: ClaimFacts): ClaimDecision {
  const supported = f.evidence.roles.length > 0;
  const customerEvidence = f.evidence.roles.includes('supporting');
  const extra = f.suggestedNote ? ` ${f.suggestedNote.trim()}` : '';
  switch (f.kind) {
    case 'outcome':
      if (customerEvidence) {
        return { disposition: 'needs_review', dispositionNote: `Customer or study evidence is attached; the owner decides.${extra}`, rewriteText: null, evidenceStatus: 'supported', reviewStatus: 'proposed' };
      }
      return {
        disposition: 'remove',
        dispositionNote: `No customer or study evidence. Remove.${extra || ' Show the product instead.'}`,
        rewriteText: null,
        evidenceStatus: 'unsupported',
        reviewStatus: 'proposed',
      };
    case 'personal_experience':
      if (!f.fictionalPresenter) {
        return { disposition: 'needs_review', dispositionNote: 'Personal experience needs the speaker\'s own confirmation.', rewriteText: null, evidenceStatus: supported ? 'supported' : 'unsupported', reviewStatus: 'proposed' };
      }
      return {
        disposition: 'rewrite',
        dispositionNote: 'A fictional presenter has no personal history. Rewrite as a demonstration.',
        rewriteText: f.rewriteText?.trim() || `Here is how ${f.productName} is used, step by step.`,
        evidenceStatus: supported ? 'supported' : 'unsupported',
        reviewStatus: 'proposed',
      };
    case 'testimonial':
      if (f.verifiedTestimonial) {
        return { disposition: 'needs_review', dispositionNote: `A verified testimonial is on file; the owner decides.${extra}`, rewriteText: null, evidenceStatus: 'supported', reviewStatus: 'proposed' };
      }
      return {
        disposition: 'remove',
        dispositionNote: 'A testimonial needs a verified customer and their permission. None is on file.',
        rewriteText: null,
        evidenceStatus: 'unsupported',
        reviewStatus: 'rejected',
      };
    case 'comparison':
      if (!supported) {
        return { disposition: 'remove', dispositionNote: `No source supports this comparison. Remove.${extra}`, rewriteText: null, evidenceStatus: 'unsupported', reviewStatus: 'proposed' };
      }
      break;
    default:
      break;
  }
  if (!supported) {
    return { disposition: 'needs_review', dispositionNote: `No passage in the sources supports this yet.${extra}`, rewriteText: null, evidenceStatus: 'unsupported', reviewStatus: 'proposed' };
  }
  const disposition: ClaimDisposition = f.suggested === 'show_example' ? 'show_example' : 'use';
  return {
    disposition,
    dispositionNote: f.suggestedNote?.trim() || (disposition === 'show_example' ? 'Show the example from the source.' : 'Supported by the source.'),
    rewriteText: null,
    evidenceStatus: f.kind === 'price' && f.priceSuppressed ? 'conflict' : 'supported',
    reviewStatus: 'proposed',
  };
}

/**
 * May this claim appear in copy? Only when the owner approved it, its evidence is current
 * (not stale, no open conflict), and its disposition is `use` / `show_example`, or `rewrite`
 * with the rewritten text approved.
 */
export function isClaimUsable(claim: Pick<Claim, 'reviewStatus' | 'disposition' | 'evidenceStatus' | 'rewriteText'>): boolean {
  if (claim.reviewStatus !== 'approved') return false;
  if (claim.evidenceStatus === 'stale' || claim.evidenceStatus === 'conflict') return false;
  if (claim.disposition === 'use' || claim.disposition === 'show_example') return true;
  return claim.disposition === 'rewrite' && Boolean(claim.rewriteText?.trim());
}

/** The words copy may use for a usable claim: the rewrite when there is one. */
export function claimCopy(claim: Pick<Claim, 'statement' | 'disposition' | 'rewriteText'>): string {
  return claim.disposition === 'rewrite' && claim.rewriteText ? claim.rewriteText : claim.statement;
}

/* ───────────── proposing ───────────── */

const CLAIMS_SYSTEM = [
  'You list the marketing statements a promotion for this product might make, for an owner to review.',
  'Include statements about what the product contains, what it lets someone do, its price, any',
  'outcome or result a buyer might expect, and anything a presenter might say about personal use.',
  'Classify each statement by kind. Cite evidence passages (source version id, the exact locator',
  'after "@@loc", an excerpt copied word for word) only when a passage supports it. Never invent',
  'customer results, credentials or experiences. Never include personal data.',
].join(' ');

/**
 * Ask the model for statements, check their evidence, classify them with code rules and add the
 * new ones to the register. A statement already in the register is left alone. Returns how
 * many were added.
 */
export async function proposeClaims(
  ctx: Ctx,
  product: Pick<Product, 'id' | 'name'>,
  offer: OfferVersion,
  input: { items: (EvidenceSource & { role: string })[]; index: SegmentIndex; documents: LlmDocument[]; jobId: string | null; signal?: AbortSignal },
): Promise<number> {
  const offerDoc: LlmDocument = {
    id: offer.id,
    label: `Offer draft ${offer.versionNo}`,
    text: JSON.stringify({ title: offer.title, edition: offer.edition, task: offer.task, contents: offer.contents, priceMinor: offer.priceMinor, currency: offer.currency }),
  };
  const { data } = await generateJson(ctx, {
    purpose: 'evidence.claims',
    workflow: 'product_research',
    system: CLAIMS_SYSTEM,
    documents: [...input.documents, offerDoc],
    instruction: `List the statements for "${product.name.replace(/["\n]/g, ' ')}" with kind, evidence, a suggested disposition and, for personal experience, a demonstration rewrite.`,
    schema: ClaimsExtractionSchema,
    jobId: input.jobId,
    signal: input.signal,
  });

  const roleOf = new Map(input.items.map((i) => [i.version.id, i.role]));
  return ctx.db(async (tx) => {
    const existing = await tx
      .select({ statement: claims.statement })
      .from(claims)
      .where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.productId, product.id)));
    const known = new Set(existing.map((c) => squash(c.statement)));
    const verified = await tx
      .select({ id: rightsGrants.id })
      .from(rightsGrants)
      .where(
        and(
          eq(rightsGrants.workspaceId, ctx.workspaceId),
          eq(rightsGrants.productId, product.id),
          eq(rightsGrants.subjectType, 'testimonial'),
          eq(rightsGrants.status, 'active'),
        ),
      )
      .limit(1);

    let added = 0;
    for (const proposal of data.claims) {
      const key = squash(proposal.statement);
      if (!key || known.has(key)) continue;
      known.add(key);
      const evidence = checkEvidenceList(proposal.evidence, input.index);
      const decision = classifyClaim({
        kind: proposal.kind,
        evidence: { roles: evidence.map((e) => roleOf.get(e.sourceVersionId) ?? 'file') },
        fictionalPresenter: true,
        verifiedTestimonial: verified.length > 0,
        priceSuppressed: offer.priceCopySuppressed,
        suggested: proposal.suggestedDisposition,
        suggestedNote: proposal.note,
        rewriteText: proposal.rewriteText,
        productName: product.name,
      });
      await insertClaim(ctx, product.id, offer.id, proposal.statement, proposal.kind, decision, evidence, 'ai', added);
      added++;
    }
    if (added > 0) {
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'claims.proposed',
        subjectType: 'offer_version',
        subjectId: offer.id,
        productId: product.id,
        summary: `Proposed ${added} statement${added === 1 ? '' : 's'} for the claim register.`,
      });
    }
    return added;
  });
}

async function insertClaim(
  ctx: Ctx,
  productId: string,
  offerVersionId: string | null,
  statement: string,
  kind: ClaimKind,
  decision: ClaimDecision,
  evidence: FieldEvidence[],
  origin: Claim['origin'],
  /** Position in a batch: keeps the register in the order statements were proposed. */
  order = 0,
): Promise<Claim> {
  const createdAt = new Date(ctx.now().getTime() + order);
  return ctx.db(async (tx) => {
    const [claim] = await tx
      .insert(claims)
      .values({
        id: newId('claim'),
        workspaceId: ctx.workspaceId,
        productId,
        offerVersionId,
        statement: statement.trim(),
        kind,
        disposition: decision.disposition,
        dispositionNote: decision.dispositionNote,
        rewriteText: decision.rewriteText,
        evidenceStatus: decision.evidenceStatus,
        reviewStatus: decision.reviewStatus,
        origin,
        ...(decision.reviewStatus === 'rejected' ? { reviewedBy: 'rules', reviewedAt: ctx.now() } : {}),
        createdAt,
        updatedAt: createdAt,
      })
      .returning();
    if (evidence.length > 0) {
      await tx.insert(claimEvidence).values(
        evidence.map((e) => ({
          id: newId('claimEvidence'),
          workspaceId: ctx.workspaceId,
          claimId: claim!.id,
          sourceVersionId: e.sourceVersionId,
          locator: e.locator,
          excerpt: e.excerpt,
          createdAt: ctx.now(),
        })),
      );
    }
    return claim!;
  });
}

/** An owner-written statement, classified by the same rules. */
export async function addClaim(
  ctx: Ctx,
  productId: string,
  input: { statement: string; kind: ClaimKind; evidence?: { sourceVersionId: string; locator: FieldEvidence['locator']; excerpt: string }[] },
): Promise<Claim> {
  requireRole(ctx, 'editor');
  const statement = z.string().trim().min(3, 'Write the statement.').max(300).parse(input.statement);
  return ctx.db(async (tx) => {
    const ids = [...new Set((input.evidence ?? []).map((e) => e.sourceVersionId))];
    const segs = await segmentsByVersion(ctx, ids);
    const evidence = checkEvidenceList(input.evidence ?? [], segs);
    const verified = await tx
      .select({ id: rightsGrants.id })
      .from(rightsGrants)
      .where(and(eq(rightsGrants.workspaceId, ctx.workspaceId), eq(rightsGrants.productId, productId), eq(rightsGrants.subjectType, 'testimonial'), eq(rightsGrants.status, 'active')))
      .limit(1);
    const suppressed = await tx
      .select({ id: offerVersions.id })
      .from(offerVersions)
      .where(
        and(
          eq(offerVersions.workspaceId, ctx.workspaceId),
          eq(offerVersions.productId, productId),
          eq(offerVersions.priceCopySuppressed, true),
          sql`${offerVersions.status} <> 'superseded'`,
        ),
      )
      .limit(1);
    const decision = classifyClaim({
      kind: input.kind,
      evidence: { roles: evidence.map(() => 'file') },
      fictionalPresenter: true,
      verifiedTestimonial: verified.length > 0,
      priceSuppressed: suppressed.length > 0,
      suggested: 'use',
      suggestedNote: null,
      rewriteText: null,
      productName: 'the product',
    });
    const claim = await insertClaim(ctx, productId, null, statement, input.kind, decision, evidence, 'owner');
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'claim.added',
      subjectType: 'claim',
      subjectId: claim.id,
      productId,
      summary: `Added the statement "${statement.slice(0, 120)}".`,
    });
    return claim;
  });
}

/* ───────────── reading ───────────── */

export interface ClaimFilters {
  reviewStatus?: Claim['reviewStatus'];
  disposition?: ClaimDisposition;
  offerVersionId?: string;
  usableOnly?: boolean;
}

export interface ClaimWithEvidence extends Claim {
  evidence: ClaimEvidenceRow[];
  usable: boolean;
}

export async function listClaims(ctx: Ctx, productId: string, filters: ClaimFilters = {}): Promise<ClaimWithEvidence[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const rows = await tx
      .select()
      .from(claims)
      .where(
        and(
          eq(claims.workspaceId, ctx.workspaceId),
          eq(claims.productId, productId),
          ...(filters.reviewStatus ? [eq(claims.reviewStatus, filters.reviewStatus)] : []),
          ...(filters.disposition ? [eq(claims.disposition, filters.disposition)] : []),
          ...(filters.offerVersionId ? [eq(claims.offerVersionId, filters.offerVersionId)] : []),
        ),
      )
      .orderBy(asc(claims.createdAt), asc(claims.id));
    const ev = rows.length
      ? await tx
          .select()
          .from(claimEvidence)
          .where(and(eq(claimEvidence.workspaceId, ctx.workspaceId), inArray(claimEvidence.claimId, rows.map((r) => r.id))))
          .orderBy(asc(claimEvidence.createdAt))
      : [];
    const out = rows.map((r) => ({ ...r, evidence: ev.filter((e) => e.claimId === r.id), usable: isClaimUsable(r) }));
    return filters.usableOnly ? out.filter((c) => c.usable) : out;
  });
}

/** Claims that copy may use right now. */
export async function listUsableClaims(ctx: Ctx, productId: string): Promise<ClaimWithEvidence[]> {
  return listClaims(ctx, productId, { usableOnly: true });
}

export async function getClaim(ctx: Ctx, claimId: string): Promise<ClaimWithEvidence | null> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const [row] = await tx.select().from(claims).where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.id, claimId))).limit(1);
    if (!row) return null;
    const ev = await tx.select().from(claimEvidence).where(and(eq(claimEvidence.workspaceId, ctx.workspaceId), eq(claimEvidence.claimId, claimId)));
    return { ...row, evidence: ev, usable: isClaimUsable(row) };
  });
}

/* ───────────── deciding ───────────── */

export const claimDecisionSchema = z.object({
  action: z.enum(['approve', 'reject', 'restrict']),
  note: z.string().trim().max(500).optional(),
  /** For a `rewrite` claim: the demonstration wording the owner approves. */
  rewriteText: z.string().trim().min(3).max(300).optional(),
});
export type ClaimDecisionInput = z.input<typeof claimDecisionSchema>;

/**
 * The owner approves, rejects or restricts a statement (REQUIREMENTS W2: claims need the
 * owner). A removed statement cannot be approved. Rejecting or restricting a statement that
 * drafts rely on holds those drafts (and only those).
 */
export async function decideClaim(ctx: Ctx, claimId: string, decision: ClaimDecisionInput): Promise<Claim> {
  requireRole(ctx, 'owner');
  const input = claimDecisionSchema.parse(decision);
  return ctx.db(async (tx) => {
    const [claim] = await tx
      .select()
      .from(claims)
      .where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.id, claimId)))
      .limit(1)
      .for('update');
    if (!claim) throw new NotFoundError('Claim');

    if (input.action === 'approve') {
      if (claim.disposition === 'remove') {
        throw new ValidationError(
          claim.kind === 'testimonial'
            ? 'A testimonial can be approved only after a verified customer gave permission. Add that right first.'
            : 'This statement has no evidence that supports it, so it cannot be approved. Show the product instead.',
        );
      }
      if (claim.disposition === 'needs_review' && claim.evidenceStatus === 'unsupported') {
        throw new ValidationError('No source passage supports this statement yet. Add evidence before approving it.');
      }
      if (claim.disposition === 'rewrite' && !(input.rewriteText ?? claim.rewriteText)) {
        throw new ValidationError('Write the demonstration wording before approving this statement.', { fieldErrors: { rewriteText: ['Write the wording to approve.'] } });
      }
    }

    const reviewStatus: Claim['reviewStatus'] = input.action === 'approve' ? 'approved' : input.action === 'reject' ? 'rejected' : 'restricted';
    const [updated] = await tx
      .update(claims)
      .set({
        reviewStatus,
        ...(input.action === 'approve' && claim.disposition === 'needs_review' ? { disposition: 'use' as const } : {}),
        ...(input.rewriteText && claim.disposition === 'rewrite' ? { rewriteText: input.rewriteText } : {}),
        ...(input.note ? { dispositionNote: input.note } : {}),
        reviewedBy: actorLabel(ctx),
        reviewedAt: ctx.now(),
        updatedAt: ctx.now(),
      })
      .where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.id, claimId)))
      .returning();

    if (input.action === 'approve') {
      await releaseHolds(ctx, { causedByType: 'claim', causedById: claimId }, 'The owner approved the statement.', { workflow: 'product_research' });
    } else {
      await holdDependents(
        ctx,
        { type: 'claim', id: claimId },
        {
          reasonCode: 'claim_rejected',
          reason: `The statement "${claim.statement.slice(0, 120)}" was ${reviewStatus}. Remove it from this draft.`,
          detail: { claimId, reviewStatus },
          causedByType: 'claim',
          causedById: claimId,
          workflow: 'product_research',
        },
      );
    }
    await logActivity(ctx, {
      workflow: 'product_research',
      action: `claim.${reviewStatus}`,
      subjectType: 'claim',
      subjectId: claimId,
      productId: claim.productId,
      summary: `${reviewStatus === 'approved' ? 'Approved' : reviewStatus === 'rejected' ? 'Rejected' : 'Restricted'} the statement "${claim.statement.slice(0, 120)}".`,
      detail: { disposition: updated!.disposition, ...(input.note ? { note: input.note } : {}) },
    });
    return updated!;
  });
}

/* ───────────── price claims follow the price (REQUIREMENTS E3, F2) ───────────── */

/** Amounts a statement names, in minor units ("Only $12" → 1200 USD). */
export function amountsInStatement(text: string, currency: string): { amountMinor: number; currency: string }[] {
  const dollarCurrency = ['USD', 'CAD', 'AUD', 'NZD'].includes(currency) ? currency : 'USD';
  return detectPrices([{ locator: {}, text }], { dollarCurrency }).map((p) => ({ amountMinor: p.amountMinor, currency: p.currency }));
}

async function priceClaimsOf(ctx: Ctx, productId: string, statuses: Claim['evidenceStatus'][]): Promise<Claim[]> {
  return ctx.db((tx) =>
    tx
      .select()
      .from(claims)
      .where(and(eq(claims.workspaceId, ctx.workspaceId), eq(claims.productId, productId), eq(claims.kind, 'price'), inArray(claims.evidenceStatus, statuses))),
  );
}

/**
 * A price conflict opened: price statements are not usable while price copy is suppressed, and
 * the drafts that use them are held with the conflict as cause (released when it is resolved).
 * Returns the held subjects as `type:id` keys. Re-entrant; idempotent.
 */
export async function suspendPriceClaims(
  ctx: Ctx,
  productId: string,
  cause: { conflictId: string; reason: string; detail?: Record<string, unknown> },
): Promise<string[]> {
  return ctx.db(async (tx) => {
    const list = await priceClaimsOf(ctx, productId, ['supported', 'conflict']);
    const toMark = list.filter((c) => c.evidenceStatus === 'supported').map((c) => c.id);
    if (toMark.length > 0) {
      await tx
        .update(claims)
        .set({ evidenceStatus: 'conflict', updatedAt: ctx.now() })
        .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, toMark)));
    }
    const held: string[] = [];
    for (const claim of list) {
      for (const h of await holdDependents(
        ctx,
        { type: 'claim', id: claim.id },
        {
          reasonCode: 'price_mismatch',
          reason: cause.reason,
          detail: { ...(cause.detail ?? {}), claimId: claim.id, conflictId: cause.conflictId },
          causedByType: 'conflict',
          causedById: cause.conflictId,
          workflow: 'product_research',
        },
      )) {
        held.push(`${h.subjectType}:${h.subjectId}`);
      }
    }
    if (toMark.length > 0) {
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'claims.price_suspended',
        subjectType: 'conflict',
        subjectId: cause.conflictId,
        productId,
        summary: `${toMark.length} price statement${toMark.length === 1 ? ' is' : 's are'} not usable until the price conflict is resolved.`,
        detail: { claimIds: toMark },
      });
    }
    return held;
  });
}

/**
 * The owner chose the price. Price statements naming another amount become stale (their drafts
 * stay held, caused by the new offer version, until they are rewritten); statements that name
 * the chosen amount, or none, are usable again. Re-entrant.
 */
export async function settlePriceClaims(
  ctx: Ctx,
  productId: string,
  chosen: { priceMinor: number; currency: string; label: string; offerVersionId: string },
): Promise<{ stale: string[]; restored: string[] }> {
  return ctx.db(async (tx) => {
    const list = await priceClaimsOf(ctx, productId, ['conflict']);
    const stale: string[] = [];
    const restored: string[] = [];
    for (const claim of list) {
      const amounts = amountsInStatement(claimCopy(claim), chosen.currency);
      const matches = amounts.length === 0 || amounts.some((a) => a.amountMinor === chosen.priceMinor && a.currency === chosen.currency);
      (matches ? restored : stale).push(claim.id);
    }
    if (restored.length > 0) {
      await tx
        .update(claims)
        .set({ evidenceStatus: 'supported', updatedAt: ctx.now() })
        .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, restored)));
    }
    if (stale.length > 0) {
      await tx
        .update(claims)
        .set({ evidenceStatus: 'stale', updatedAt: ctx.now() })
        .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, stale)));
      for (const claimId of stale) {
        await holdDependents(
          ctx,
          { type: 'claim', id: claimId },
          {
            reasonCode: 'price_changed',
            reason: `The price is now ${chosen.label}. This statement names another price: rewrite it before release.`,
            detail: { claimId, priceMinor: chosen.priceMinor, currency: chosen.currency },
            causedByType: 'offer_version',
            causedById: chosen.offerVersionId,
            workflow: 'product_research',
          },
        );
      }
    }
    if (stale.length + restored.length > 0) {
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'claims.price_settled',
        subjectType: 'offer_version',
        subjectId: chosen.offerVersionId,
        productId,
        summary: `Price set to ${chosen.label}: ${stale.length} price statement${stale.length === 1 ? '' : 's'} stale, ${restored.length} usable again.`,
        detail: { stale, restored },
      });
    }
    return { stale, restored };
  });
}
