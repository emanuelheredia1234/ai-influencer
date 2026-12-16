import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { costReservations, jobs, scriptRevisions } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { activeHolds, getValidApproval, listAttention, decideApproval, requestApproval, setDependencies } from '@/server/core';
import {
  approveOfferVersion,
  getCurrentOfferVersion,
  getOfferVersion,
  importUrlSource,
  listPendingRegeneration,
  onOfferChanged,
  openConflicts,
  resolveConflict,
  setCheckoutPrice,
  type OfferChange,
} from '@/server/evidence';
import { useTestDb } from '../helpers/db';
import { asRole } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestScriptRevision } from '../helpers/records';
import { checkoutHtml, importPlanner, resetPages, servePages, setupEvidence } from './helpers';

/** Monday Map with an approved offer and three drafts: two state the price, one does not. */
async function plannerWithDrafts() {
  const s = await setupEvidence();
  const { product } = await importPlanner(s.ctx, s.drain);
  const offer = (await getCurrentOfferVersion(s.ctx, product.id))!;
  await approveOfferVersion(s.ctx, offer.id);
  const campaign = await createTestCampaign(s.ctx, product.id);
  const draft = async (deps: { type: 'offer_field' | 'claim'; id: string; key?: string }[]) => {
    const id = await createTestScriptRevision(s.ctx, await createTestCreative(s.ctx, campaign), 'approved');
    await setDependencies(s.ctx, { dependentType: 'script_revision', dependentId: id }, deps);
    const hash = `hash-${id}`;
    const approval = await requestApproval(s.ctx, { subjectType: 'script_revision', subjectId: id, contentHash: hash, binding: {} });
    await decideApproval(s.ctx, approval.id, 'approved');
    return id;
  };
  const tour = await draft([{ type: 'offer_field', id: offer.id, key: 'price' }, { type: 'offer_field', id: offer.id, key: 'contents' }]);
  const worked = await draft([{ type: 'offer_field', id: offer.id, key: 'price' }]);
  const noPrice = await draft([{ type: 'offer_field', id: offer.id, key: 'contents' }]);
  return { ...s, product, offer, tour, worked, noPrice };
}

describe('evidence: price conflict and suppression (E3, F2, Q3, release 01 exit)', () => {
  useTestDb({ postgres: true });
  afterEach(() => resetPages());

  it('a $15 checkout against a $12 file suppresses price copy and holds only the drafts that state the price', async () => {
    const { ctx, product, offer, tour, worked, noPrice } = await plannerWithDrafts();
    const result = await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    expect(result.comparison.status).toBe('mismatch');

    const [conflict] = await openConflicts(ctx, product.id);
    expect(conflict).toMatchObject({ kind: 'price_mismatch', field: 'price', status: 'open' });
    expect(conflict!.values).toEqual([
      expect.objectContaining({ label: 'File', value: '1200 USD', locator: { page: 1, line: 5 }, excerpt: '$12' }),
      expect.objectContaining({ label: 'Checkout (entered by the owner)', value: '1500 USD', locator: { line: 1 } }),
    ]);
    expect((await getOfferVersion(ctx, offer.id))!.priceCopySuppressed).toBe(true);

    expect((await activeHolds(ctx, 'script_revision', tour)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    expect((await activeHolds(ctx, 'script_revision', worked)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
    expect(await activeHolds(ctx, 'script_revision', noPrice)).toEqual([]);
    const hold = (await activeHolds(ctx, 'script_revision', tour))[0]!;
    expect(hold.detail).toMatchObject({ oldValue: '1200 USD', newValue: '1500 USD' });

    const item = (await listAttention(ctx)).find((a) => a.code === 'price_mismatch');
    expect(item).toMatchObject({ kind: 'held', title: 'Price mismatch', actionLabel: 'Review evidence', productId: product.id });
    expect(item!.body).toBe('The approved Monday Map offer is $12. The new checkout preview says $15. Two drafts mention the old price.');

    // The approved offer keeps its status; only its price copy is suppressed.
    expect(await getOfferVersion(ctx, offer.id)).toMatchObject({ status: 'approved', priceCopySuppressed: true });
    // The same mismatch again changes nothing.
    const again = await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD', sourceNote: 'Seen on the checkout preview.' });
    expect(again.created).toBe(false);
    expect(await openConflicts(ctx, product.id)).toHaveLength(1);
  });

  it('a checkout page import with a different price opens the same conflict', async () => {
    const { ctx, product, worked } = await plannerWithDrafts();
    servePages({ 'https://shop.example.com/monday-map': checkoutHtml('$15.00') });
    await importUrlSource(ctx, product.id, 'https://shop.example.com/monday-map', { role: 'checkout' });
    const [conflict] = await openConflicts(ctx, product.id);
    expect(conflict!.values[1]).toMatchObject({ label: 'Checkout page', value: '1500 USD' });
    expect(conflict!.values[1]!.locator?.url).toBe('https://shop.example.com/monday-map');
    expect((await activeHolds(ctx, 'script_revision', worked)).map((h) => h.reasonCode)).toEqual(['price_mismatch']);
  });

  it('only the owner resolves; the correction creates a new version, expires approvals and marks drafts for regeneration', async () => {
    const { ctx, drain, product, offer, tour, worked, noPrice } = await plannerWithDrafts();
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const [conflict] = await openConflicts(ctx, product.id);
    await expect(resolveConflict(asRole(ctx, 'editor'), conflict!.id, { chosenValue: '1500 USD' })).rejects.toThrow(ForbiddenError);

    const heard: OfferChange[] = [];
    const stop = onOfferChanged('test', (_ctx, change) => {
      heard.push(change);
    });
    try {
      const resolution = await resolveConflict(ctx, conflict!.id, { chosenValue: '1500 USD', note: 'The checkout is right.' });
      expect(resolution.conflict.status).toBe('resolved');
      expect(resolution.offer).toMatchObject({ versionNo: 2, status: 'draft', priceMinor: 1500, currency: 'USD', priceCopySuppressed: false, origin: 'owner' });
      expect(resolution.offer.fieldEvidence.price?.excerpt).toContain('15.00');
      expect((await getOfferVersion(ctx, offer.id))!.status).toBe('superseded');
      expect((await getCurrentOfferVersion(ctx, product.id))!.id).toBe(resolution.offer.id);

      // Approvals of the drafts that stated the price expired; the unrelated draft keeps its approval.
      expect(await getValidApproval(ctx, 'script_revision', tour, `hash-${tour}`)).toBeNull();
      expect(await getValidApproval(ctx, 'script_revision', worked, `hash-${worked}`)).toBeNull();
      expect(await getValidApproval(ctx, 'script_revision', noPrice, `hash-${noPrice}`)).not.toBeNull();

      // They stay held until regenerated; the mismatch hold itself is lifted.
      expect((await activeHolds(ctx, 'script_revision', tour)).map((h) => h.reasonCode)).toEqual(['offer_changed']);
      expect((await activeHolds(ctx, 'script_revision', worked)).map((h) => h.reasonCode)).toEqual(['offer_changed']);
      expect(await activeHolds(ctx, 'script_revision', noPrice)).toEqual([]);
      const pending = await listPendingRegeneration(ctx);
      expect(pending.map((h) => h.subjectId).sort()).toEqual([tour, worked].sort());

      expect(resolution.change.dependents.map((d) => d.dependentId).sort()).toEqual([tour, worked].sort());
      expect(resolution.change.fields).toEqual(['price']);
      expect(heard).toHaveLength(1);
      expect(heard[0]!.dependents.map((d) => [d.dependentType, d.fields])).toEqual([
        ['script_revision', ['price']],
        ['script_revision', ['price']],
      ]);

      expect((await listAttention(ctx)).some((a) => a.code === 'price_mismatch')).toBe(false);

      // Release 01 exit test: the correction starts no paid render.
      await drain();
      const paid = await withSystem((tx) => tx.select().from(costReservations).where(eq(costReservations.workspaceId, ctx.workspaceId)));
      expect(paid).toEqual([]);
      const renders = await withSystem((tx) => tx.select().from(jobs).where(and(eq(jobs.workspaceId, ctx.workspaceId), eq(jobs.type, 'render.run'))));
      expect(renders).toEqual([]);
      const rows = await withSystem((tx) => tx.select().from(scriptRevisions).where(eq(scriptRevisions.id, tour)));
      expect(rows[0]!.status).toBe('on_hold');

      // The new version needs a fresh owner approval.
      await expect(approveOfferVersion(ctx, resolution.offer.id)).resolves.toMatchObject({ status: 'approved' });
    } finally {
      stop();
    }
  });

  it('confirming the file price also requires fresh approvals and lifts the holds', async () => {
    const { ctx, product, tour } = await plannerWithDrafts();
    await setCheckoutPrice(ctx, product.id, { priceMinor: 1500, currency: 'USD' });
    const [conflict] = await openConflicts(ctx, product.id);
    const resolution = await resolveConflict(ctx, conflict!.id, { chosenValue: '1200 USD' });
    expect(resolution.offer.priceMinor).toBe(1200);
    expect(resolution.change.fields).toEqual([]);
    expect(await activeHolds(ctx, 'script_revision', tour)).toEqual([]);
    expect(await getValidApproval(ctx, 'script_revision', tour, `hash-${tour}`)).toBeNull();
  });
});
