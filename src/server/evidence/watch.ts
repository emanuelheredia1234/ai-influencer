/**
 * Change watch (REQUIREMENTS E4, L6, Q4). Web sources are re-fetched on demand, by the
 * `source.refresh` job and before release. A material change adds a dated version and holds
 * only the dependents of the offer fields and claims that changed. A failed refresh keeps the
 * last reviewed version visible, marks the claims that rely on it stale and tells the owner.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { claimEvidence, claims, conflicts, offerVersions, sources, sourceVersions } from '@/db/schema';
import { NotFoundError, errorMessage, isAppError } from '@/lib/errors';
import { enqueueJob, holdDependents, logActivity, requireRole, resolveAttention, upsertAttention, type Ctx } from '@/server/core';
import { comparePrices } from './conflicts';
import { expireRightsGrants } from './rights';
import { pageFetcher } from './fetcher';
import { setProductHealth } from './products';
import { addFetchedVersion, fetchPage, segmentsByVersion } from './sources';
import { countWords, priceLabel, squash, type OfferField, type Source, type SourceSegment } from './types';

export interface RefreshOutcome {
  sourceId: string;
  status: 'unchanged' | 'changed' | 'failed' | 'skipped';
  versionId: string | null;
  changedFields: OfferField[];
  staleClaims: number;
  heldCount: number;
  message: string;
}

function refreshAttentionKey(sourceId: string): string {
  return `source_refresh:${sourceId}`;
}

async function loadSource(ctx: Ctx, sourceId: string): Promise<Source> {
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.id, sourceId)))
      .limit(1),
  );
  if (!rows[0]) throw new NotFoundError('Source');
  return rows[0];
}

function textContains(segments: SourceSegment[], excerpt: string): boolean {
  const needle = squash(excerpt).replace(/^…|…$/g, '').trim();
  if (!needle) return false;
  return segments.some((s) => squash(s.text).includes(needle));
}

/**
 * Re-fetch one web source. Network first, outside any transaction; then one transaction for
 * what changed. Files are not re-fetched (a new upload is a new version): `skipped`.
 */
export async function refreshSource(ctx: Ctx, sourceId: string, opts: { signal?: AbortSignal } = {}): Promise<RefreshOutcome> {
  requireRole(ctx, 'editor');
  const source = await loadSource(ctx, sourceId);
  if (source.kind !== 'url' || !source.url) {
    return { sourceId, status: 'skipped', versionId: source.currentVersionId, changedFields: [], staleClaims: 0, heldCount: 0, message: 'Files change only when a new version is uploaded.' };
  }

  let page;
  try {
    page = await fetchPage(ctx, source.url, opts.signal);
  } catch (error) {
    return recordRefreshFailure(ctx, source, isAppError(error) ? error.message : 'The page could not be opened.', errorMessage(error));
  }

  const previousVersionId = source.currentVersionId;
  return ctx.db(async (tx) => {
    const { version, created } = await addFetchedVersion(ctx, source, page);
    if (!created) {
      await tx
        .update(sources)
        .set({ status: 'current', lastCheckedAt: ctx.now(), lastError: null })
        .where(and(eq(sources.id, source.id), eq(sources.workspaceId, ctx.workspaceId)));
      const restored = await unstaleClaims(ctx, source);
      await setProductHealth(ctx, source.productId, 'current', { refreshedOk: true });
      await resolveAttention(ctx, refreshAttentionKey(source.id));
      await logActivity(ctx, {
        workflow: 'product_research',
        action: 'source.checked',
        subjectType: 'source',
        subjectId: source.id,
        productId: source.productId,
        summary: `Checked "${source.label}": no change.${restored ? ` ${restored} stale claim${restored === 1 ? '' : 's'} current again.` : ''}`,
      });
      return { sourceId, status: 'unchanged', versionId: version.id, changedFields: [], staleClaims: 0, heldCount: 0, message: 'No change since the last check.' };
    }
    return applyMaterialChange(ctx, source, previousVersionId, version.id);
  });
}

/** Compare the new version with what the live offer and the claims cite; hold what changed. */
async function applyMaterialChange(ctx: Ctx, source: Source, previousVersionId: string | null, newVersionId: string): Promise<RefreshOutcome> {
  return ctx.db(async (tx) => {
    const segs = (await segmentsByVersion(ctx, [newVersionId])).get(newVersionId) ?? [];
    const allVersions = await tx
      .select({ id: sourceVersions.id, detectedPrices: sourceVersions.detectedPrices })
      .from(sourceVersions)
      .where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), eq(sourceVersions.sourceId, source.id)));
    const ofThisSource = new Set(allVersions.map((v) => v.id));
    const previous = allVersions.find((v) => v.id === previousVersionId);
    const current = allVersions.find((v) => v.id === newVersionId);

    const offers = await tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, source.productId), sql`${offerVersions.status} <> 'superseded'`));

    const reason = `"${source.label}" changed on ${ctx.now().toISOString().slice(0, 10)}. Review the change before this is released.`;
    const changed = new Set<OfferField>();
    const heldKeys = new Set<string>();
    for (const offer of offers) {
      for (const [field, ev] of Object.entries(offer.fieldEvidence)) {
        if (!ofThisSource.has(ev.sourceVersionId)) continue;
        if (textContains(segs, ev.excerpt)) continue;
        changed.add(field as OfferField);
      }
      if (source.role !== 'checkout') {
        const before = JSON.stringify((previous?.detectedPrices ?? []).map((p) => `${p.amountMinor} ${p.currency}`));
        const after = JSON.stringify((current?.detectedPrices ?? []).map((p) => `${p.amountMinor} ${p.currency}`));
        if (before !== after && offer.fieldEvidence.price && ofThisSource.has(offer.fieldEvidence.price.sourceVersionId)) changed.add('price');
      }
    }
    for (const offer of offers) {
      for (const field of changed) {
        const held = await holdDependents(
          ctx,
          { type: 'offer_field', id: offer.id, key: field },
          { reasonCode: 'source_changed', reason, detail: { field, sourceId: source.id, previousVersionId, newVersionId }, causedByType: 'source_version', causedById: newVersionId, workflow: 'product_research' },
        );
        for (const h of held) heldKeys.add(`${h.subjectType}:${h.subjectId}`);
      }
    }

    // Claims whose cited passage is gone are stale; drafts that use them are held.
    const evidenceRows = await tx
      .select({ claimId: claimEvidence.claimId, sourceVersionId: claimEvidence.sourceVersionId, excerpt: claimEvidence.excerpt })
      .from(claimEvidence)
      .innerJoin(claims, eq(claims.id, claimEvidence.claimId))
      .where(and(eq(claimEvidence.workspaceId, ctx.workspaceId), eq(claims.productId, source.productId)));
    const staleIds = [...new Set(evidenceRows.filter((e) => ofThisSource.has(e.sourceVersionId) && !textContains(segs, e.excerpt)).map((e) => e.claimId))];
    if (staleIds.length > 0) {
      await tx
        .update(claims)
        .set({ evidenceStatus: 'stale', updatedAt: ctx.now() })
        .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, staleIds)));
      for (const claimId of staleIds) {
        const held = await holdDependents(
          ctx,
          { type: 'claim', id: claimId },
          { reasonCode: 'source_changed', reason, detail: { claimId, sourceId: source.id, newVersionId }, causedByType: 'source_version', causedById: newVersionId, workflow: 'product_research' },
        );
        for (const h of held) heldKeys.add(`${h.subjectType}:${h.subjectId}`);
      }
    }

    const material = changed.size > 0 || staleIds.length > 0;
    await tx
      .update(sources)
      .set({ status: material ? 'changed' : 'current', lastCheckedAt: ctx.now(), lastError: null })
      .where(and(eq(sources.id, source.id), eq(sources.workspaceId, ctx.workspaceId)));
    await setProductHealth(ctx, source.productId, material ? 'changed' : 'current', { refreshedOk: true });
    if (material) {
      const fields = [...changed];
      await upsertAttention(ctx, {
        kind: 'review',
        code: 'source_changed',
        title: 'Source changed',
        body: `"${source.label}" changed${fields.length ? ` (${fields.join(', ')})` : ''}. ${countWords(heldKeys.size, 'draft is', 'drafts are')} on hold; nothing else was touched.`,
        actionLabel: 'Review evidence',
        actionHref: `/app/products/${source.productId}?tab=sources`,
        dedupeKey: refreshAttentionKey(source.id),
        subjectType: 'source',
        subjectId: source.id,
        productId: source.productId,
      });
    } else {
      await resolveAttention(ctx, refreshAttentionKey(source.id));
    }
    await logActivity(ctx, {
      workflow: 'product_research',
      action: material ? 'source.changed' : 'source.updated',
      subjectType: 'source',
      subjectId: source.id,
      productId: source.productId,
      summary: material
        ? `"${source.label}" changed: ${[...changed].join(', ') || 'cited passages'}; ${heldKeys.size} dependent${heldKeys.size === 1 ? '' : 's'} held, ${staleIds.length} claim${staleIds.length === 1 ? '' : 's'} stale.`
        : `"${source.label}" has a new version; nothing the offer or the claims cite changed.`,
      detail: { previousVersionId, newVersionId, changedFields: [...changed], staleClaims: staleIds, held: [...heldKeys] },
    });
    return {
      sourceId: source.id,
      status: material ? 'changed' : 'unchanged',
      versionId: newVersionId,
      changedFields: [...changed],
      staleClaims: staleIds.length,
      heldCount: heldKeys.size,
      message: material ? 'The page changed in a way that affects the offer or its claims.' : 'The page changed, but nothing the offer cites.',
    };
  });
}

/**
 * A refresh that failed (REQUIREMENTS L6): the last version stays current and visible, claims
 * that rely on this source are marked stale, the product shows `failed`, and the owner hears.
 */
async function recordRefreshFailure(ctx: Ctx, source: Source, message: string, technical: string): Promise<RefreshOutcome> {
  return ctx.db(async (tx) => {
    await tx
      .update(sources)
      .set({ status: 'failed', lastError: message.slice(0, 500) })
      .where(and(eq(sources.id, source.id), eq(sources.workspaceId, ctx.workspaceId)));
    const versionIds = (
      await tx.select({ id: sourceVersions.id }).from(sourceVersions).where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), eq(sourceVersions.sourceId, source.id)))
    ).map((v) => v.id);
    let stale: string[] = [];
    if (versionIds.length > 0) {
      const rows = await tx
        .selectDistinct({ claimId: claimEvidence.claimId })
        .from(claimEvidence)
        .where(and(eq(claimEvidence.workspaceId, ctx.workspaceId), inArray(claimEvidence.sourceVersionId, versionIds)));
      stale = rows.map((r) => r.claimId);
      if (stale.length > 0) {
        await tx
          .update(claims)
          .set({ evidenceStatus: 'stale', updatedAt: ctx.now() })
          .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, stale)));
      }
    }
    await setProductHealth(ctx, source.productId, 'failed');
    await upsertAttention(ctx, {
      kind: 'review',
      code: 'source_refresh_failed',
      title: 'Source check failed',
      body: `"${source.label}" could not be checked: ${message} The last reviewed version stays visible. ${countWords(stale.length, 'claim that relies', 'claims that rely')} on it ${stale.length === 1 ? 'is' : 'are'} marked stale until the page can be checked again.`,
      actionLabel: 'Review sources',
      actionHref: `/app/products/${source.productId}?tab=sources`,
      dedupeKey: refreshAttentionKey(source.id),
      subjectType: 'source',
      subjectId: source.id,
      productId: source.productId,
    });
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'source.refresh_failed',
      subjectType: 'source',
      subjectId: source.id,
      productId: source.productId,
      summary: `Could not check "${source.label}": ${message}`,
      detail: { staleClaims: stale, error: technical.slice(0, 300) },
    });
    return { sourceId: source.id, status: 'failed', versionId: source.currentVersionId, changedFields: [], staleClaims: stale.length, heldCount: 0, message };
  });
}

/** After a clean check, claims made stale by this source become supported again if their passage is still there. */
async function unstaleClaims(ctx: Ctx, source: Source): Promise<number> {
  if (!source.currentVersionId) return 0;
  return ctx.db(async (tx) => {
    const segs = (await segmentsByVersion(ctx, [source.currentVersionId!])).get(source.currentVersionId!) ?? [];
    const versionIds = (
      await tx.select({ id: sourceVersions.id }).from(sourceVersions).where(and(eq(sourceVersions.workspaceId, ctx.workspaceId), eq(sourceVersions.sourceId, source.id)))
    ).map((v) => v.id);
    const rows = await tx
      .select({ claimId: claimEvidence.claimId, excerpt: claimEvidence.excerpt, sourceVersionId: claimEvidence.sourceVersionId })
      .from(claimEvidence)
      .innerJoin(claims, eq(claims.id, claimEvidence.claimId))
      .where(and(eq(claimEvidence.workspaceId, ctx.workspaceId), eq(claims.productId, source.productId), eq(claims.evidenceStatus, 'stale')));
    const mine = rows.filter((r) => versionIds.includes(r.sourceVersionId));
    const ok = [...new Set(mine.map((r) => r.claimId))].filter((id) => mine.filter((r) => r.claimId === id).every((r) => textContains(segs, r.excerpt)));
    if (ok.length > 0) {
      await tx
        .update(claims)
        .set({ evidenceStatus: 'supported', updatedAt: ctx.now() })
        .where(and(eq(claims.workspaceId, ctx.workspaceId), inArray(claims.id, ok)));
    }
    return ok.length;
  });
}

/** Queue a refresh of every web source of a product (the `source.refresh` job). */
export async function requestRefresh(ctx: Ctx, productId: string): Promise<string[]> {
  requireRole(ctx, 'editor');
  const rows = await ctx.db((tx) =>
    tx
      .select({ id: sources.id })
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, productId), eq(sources.kind, 'url'))),
  );
  const stamp = ctx.now().toISOString().slice(0, 16);
  const ids: string[] = [];
  for (const row of rows) {
    const { job } = await enqueueJob(ctx, {
      type: 'source.refresh',
      taskKey: `source.refresh:${row.id}:${stamp}`,
      payload: { sourceId: row.id },
      subject: { type: 'source', id: row.id },
    });
    ids.push(job.id);
  }
  return ids;
}

export interface ReleaseChange {
  kind: 'source_changed' | 'refresh_failed' | 'price_mismatch' | 'destination_failed';
  message: string;
  sourceId?: string;
  fields?: OfferField[];
  conflictId?: string;
}

/**
 * Check the destination and checkout again right before a release (REQUIREMENTS E4, D2).
 * Re-fetches every web source of the product, then reports what would make a release wrong:
 * material changes, failed checks, an open price conflict, a checkout link that does not open.
 * Call it outside any transaction.
 */
export async function recheckBeforeRelease(ctx: Ctx, input: { productId: string; signal?: AbortSignal }): Promise<{ ok: boolean; changes: ReleaseChange[] }> {
  requireRole(ctx, 'editor');
  // Grants past their expiry stop counting before anything is released (E6, I2).
  await expireRightsGrants(ctx, { productId: input.productId });
  const productSources = await ctx.db((tx) =>
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.workspaceId, ctx.workspaceId), eq(sources.productId, input.productId))),
  );
  const changes: ReleaseChange[] = [];
  for (const source of productSources.filter((s) => s.kind === 'url')) {
    const outcome = await refreshSource(ctx, source.id, { signal: input.signal });
    if (outcome.status === 'failed') changes.push({ kind: 'refresh_failed', sourceId: source.id, message: `"${source.label}" could not be checked: ${outcome.message}` });
    if (outcome.status === 'changed') {
      changes.push({ kind: 'source_changed', sourceId: source.id, fields: outcome.changedFields, message: `"${source.label}" changed (${outcome.changedFields.join(', ') || 'cited passages'}).` });
    }
  }
  // Still changed from an earlier check and not reviewed since.
  for (const source of productSources) {
    if (source.status === 'changed' && !changes.some((c) => c.sourceId === source.id)) {
      changes.push({ kind: 'source_changed', sourceId: source.id, message: `"${source.label}" changed since it was last reviewed.` });
    }
  }

  // Compare the checkout price with the offer again, whether or not a conflict is open: a page
  // that did not change can still disagree with an offer the owner kept (E3, F2). A mismatch
  // (re)opens the conflict, which is reported below.
  await comparePrices(ctx, input.productId);

  const { offer, open } = await ctx.db(async (tx) => {
    const [offerRow] = await tx
      .select()
      .from(offerVersions)
      .where(and(eq(offerVersions.workspaceId, ctx.workspaceId), eq(offerVersions.productId, input.productId), sql`${offerVersions.status} <> 'superseded'`))
      .orderBy(sql`case when ${offerVersions.status} = 'approved' then 0 else 1 end`, desc(offerVersions.versionNo))
      .limit(1);
    const openRows = await tx
      .select()
      .from(conflicts)
      .where(and(eq(conflicts.workspaceId, ctx.workspaceId), eq(conflicts.productId, input.productId), eq(conflicts.status, 'open')));
    return { offer: offerRow ?? null, open: openRows };
  });
  for (const conflict of open) {
    const [a, b] = conflict.values;
    const label = (v: typeof a) => {
      const m = v ? /^(\d+) ([A-Z]{3})$/.exec(v.value) : null;
      return m ? priceLabel(Number(m[1]), m[2]!) : (v?.value ?? '—');
    };
    changes.push({ kind: 'price_mismatch', conflictId: conflict.id, message: `Price mismatch: ${a?.label ?? 'file'} ${label(a)}, ${b?.label ?? 'checkout'} ${label(b)}.` });
  }

  const checkoutUrl = offer?.checkoutUrl;
  if (checkoutUrl && !productSources.some((s) => s.kind === 'url' && s.url === checkoutUrl)) {
    try {
      const result = await pageFetcher()(checkoutUrl, { allowHosts: ctx.workspace.settings.allowedImportHosts, timeoutMs: 8_000, maxBytes: 512 * 1024 });
      if (result.status >= 400) changes.push({ kind: 'destination_failed', message: `The checkout link answered with status ${result.status}.` });
    } catch (error) {
      changes.push({ kind: 'destination_failed', message: `The checkout link did not open: ${isAppError(error) ? error.message : 'unknown error'}` });
    }
  }

  await logActivity(ctx, {
    workflow: 'product_research',
    action: 'release.rechecked',
    subjectType: 'product',
    subjectId: input.productId,
    productId: input.productId,
    summary: changes.length === 0 ? 'Checked sources and destination before release: nothing changed.' : `Checked sources and destination before release: ${changes.length} issue${changes.length === 1 ? '' : 's'}.`,
    detail: { changes: changes.map((c) => c.kind) },
  });
  return { ok: changes.length === 0, changes };
}
