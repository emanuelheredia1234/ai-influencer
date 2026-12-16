/**
 * What happens to drafts, pages and posts when an offer changes (REQUIREMENTS E4, F2, release
 * 01 exit test): only the dependents of the changed fields are touched. Their approvals expire,
 * they stay held (reason `offer_changed`) until they are regenerated, and the listeners other
 * domains registered with `onOfferChanged` hear about them once the change has committed.
 */
import { afterCommit } from '@/db/client';
import { expireApprovals, holdDependents, listActiveHolds, type Ctx, type Hold } from '@/server/core';
import { OFFER_FIELDS, type OfferField, type OfferVersion } from './types';

export interface AffectedDependent {
  dependentType: string;
  dependentId: string;
  /** Offer fields of the old version this dependent relied on that changed. */
  fields: OfferField[];
}

export interface OfferChange {
  productId: string;
  fromOfferVersionId: string;
  toOfferVersionId: string;
  fields: OfferField[];
  reason: string;
  /** Drafts, pages and posts to regenerate against the new offer version. */
  dependents: AffectedDependent[];
}

export type OfferChangeListener = (ctx: Ctx, change: OfferChange) => Promise<void> | void;

const registry = globalThis as unknown as { __evidenceOfferListeners?: Map<string, OfferChangeListener> };
function listeners(): Map<string, OfferChangeListener> {
  return (registry.__evidenceOfferListeners ??= new Map());
}

/**
 * Hear about offer changes (e.g. creative regenerating affected drafts). Listeners run after
 * the change has committed, outside any transaction; do slow work in a job. Registering the
 * same name again replaces the listener. Returns a function that removes it.
 */
export function onOfferChanged(name: string, listener: OfferChangeListener): () => void {
  listeners().set(name, listener);
  return () => {
    if (listeners().get(name) === listener) listeners().delete(name);
  };
}

/** An offer version was superseded (replaced by a newer version). */
export interface OfferSupersededEvent {
  productId: string;
  offerVersionId: string;
  versionNo: number;
  note: string;
}

export type OfferSupersededListener = (ctx: Ctx, event: OfferSupersededEvent) => Promise<void>;

const supersededRegistry = globalThis as unknown as { __evidenceOfferSupersededListeners?: Map<string, OfferSupersededListener> };
function supersededListeners(): Map<string, OfferSupersededListener> {
  return (supersededRegistry.__evidenceOfferSupersededListeners ??= new Map());
}

/**
 * Hear when an offer version is superseded (e.g. traffic telling the owner that a published page
 * still sells it). Runs after the change has committed, outside any transaction; a failing
 * listener is logged and does not undo the change. Returns a function that removes it.
 */
export function onOfferSuperseded(name: string, listener: OfferSupersededListener): () => void {
  supersededListeners().set(name, listener);
  return () => {
    if (supersededListeners().get(name) === listener) supersededListeners().delete(name);
  };
}

/** Tell the superseded-offer listeners once the caller's transaction has committed. */
export async function notifyOfferSuperseded(ctx: Ctx, event: OfferSupersededEvent): Promise<void> {
  const sys: Ctx = { ...ctx, actor: { type: 'system', id: null, role: null, name: 'Offer change' } };
  await afterCommit(async () => {
    for (const listener of supersededListeners().values()) await listener(sys, event);
  });
}

/** A price conflict that suppressed price copy and held the drafts, pages and posts stating it. */
export interface PriceConflictEvent {
  productId: string;
  conflictId: string;
  reason: string;
  /** Subjects held by this conflict (`type:id`). */
  held: string[];
}

export type PriceConflictListener = (ctx: Ctx, event: PriceConflictEvent) => Promise<void>;

const conflictRegistry = globalThis as unknown as { __evidencePriceConflictListeners?: Map<string, PriceConflictListener> };
function conflictListeners(): Map<string, PriceConflictListener> {
  return (conflictRegistry.__evidencePriceConflictListeners ??= new Map());
}

/**
 * Hear about a price conflict as soon as its holds are placed: unlike `onOfferChanged`, the
 * listener runs INSIDE the transaction that opens the conflict, so what it changes (e.g.
 * creative taking held renders off the public) commits or rolls back with the holds. Keep it
 * to database work; a failure fails the price check. The context acts as the system (the price
 * check, not whoever triggered it, decides). Returns a function that removes the listener.
 */
export function onPriceConflict(name: string, listener: PriceConflictListener): () => void {
  conflictListeners().set(name, listener);
  return () => {
    if (conflictListeners().get(name) === listener) conflictListeners().delete(name);
  };
}

/** Run the price-conflict listeners in the caller's open transaction. */
export async function notifyPriceConflict(ctx: Ctx, event: PriceConflictEvent): Promise<void> {
  const sys: Ctx = { ...ctx, actor: { type: 'system', id: null, role: null, name: 'Price check' } };
  for (const listener of conflictListeners().values()) await listener(sys, event);
}

/** Offer fields whose stored values differ between two versions. */
export function changedFields(a: OfferVersion, b: OfferVersion): OfferField[] {
  const value = (o: OfferVersion, f: OfferField): unknown => {
    switch (f) {
      case 'price':
        return [o.priceMinor, o.currency];
      case 'allowedPreview':
        return [...o.allowedPreview.pages].sort((x, y) => x - y);
      default:
        return o[f];
    }
  };
  return OFFER_FIELDS.filter((f) => JSON.stringify(value(a, f)) !== JSON.stringify(value(b, f)));
}

/**
 * Hold and expire the approvals of every dependent of the changed fields of `from`, and tell
 * the listeners after commit. Re-entrant: joins the caller's transaction.
 */
export async function propagateOfferChange(
  ctx: Ctx,
  input: { productId: string; from: OfferVersion; to: OfferVersion; fields: OfferField[]; reason: string; detail?: Record<string, unknown> },
): Promise<OfferChange> {
  const byDependent = new Map<string, AffectedDependent>();
  await ctx.db(async () => {
    for (const field of input.fields) {
      const held = await holdDependents(
        ctx,
        { type: 'offer_field', id: input.from.id, key: field },
        {
          reasonCode: 'offer_changed',
          reason: input.reason,
          detail: { field, fromOfferVersionId: input.from.id, toOfferVersionId: input.to.id, ...(input.detail ?? {}) },
          causedByType: 'offer_version',
          causedById: input.to.id,
          workflow: 'product_research',
        },
      );
      for (const subject of held) {
        const key = `${subject.subjectType}\u0000${subject.subjectId}`;
        const entry = byDependent.get(key) ?? { dependentType: subject.subjectType, dependentId: subject.subjectId, fields: [] };
        if (!entry.fields.includes(field)) entry.fields.push(field);
        byDependent.set(key, entry);
      }
    }
    // Whole-version dependents are affected by any change.
    if (input.fields.length > 0) {
      const held = await holdDependents(
        ctx,
        { type: 'offer_version', id: input.from.id },
        {
          reasonCode: 'offer_changed',
          reason: input.reason,
          detail: { fields: input.fields, fromOfferVersionId: input.from.id, toOfferVersionId: input.to.id, ...(input.detail ?? {}) },
          causedByType: 'offer_version',
          causedById: input.to.id,
          workflow: 'product_research',
        },
      );
      for (const subject of held) {
        const key = `${subject.subjectType}\u0000${subject.subjectId}`;
        const entry = byDependent.get(key) ?? { dependentType: subject.subjectType, dependentId: subject.subjectId, fields: [] };
        for (const f of input.fields) if (!entry.fields.includes(f)) entry.fields.push(f);
        byDependent.set(key, entry);
      }
    }
    for (const dependent of byDependent.values()) {
      await expireApprovals(ctx, dependent.dependentType, dependent.dependentId, input.reason, { workflow: 'product_research' });
    }
  });

  const change: OfferChange = {
    productId: input.productId,
    fromOfferVersionId: input.from.id,
    toOfferVersionId: input.to.id,
    fields: input.fields,
    reason: input.reason,
    dependents: [...byDependent.values()],
  };
  if (change.dependents.length > 0 || change.fields.length > 0) {
    await afterCommit(async () => {
      for (const listener of listeners().values()) await listener(ctx, change);
    });
  }
  return change;
}

/**
 * Drafts, pages and posts still waiting to be regenerated after an offer change: they carry an
 * active `offer_changed` hold. Creative regenerates them and the new revision replaces the old.
 */
export async function listPendingRegeneration(ctx: Ctx, opts: { offerVersionId?: string } = {}): Promise<Hold[]> {
  const holds = await listActiveHolds(ctx, { reasonCode: 'offer_changed' });
  return opts.offerVersionId ? holds.filter((h) => h.causedById === opts.offerVersionId) : holds;
}
