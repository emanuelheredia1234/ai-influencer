import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { rowsOf } from '@/db/client';
import { campaigns, creatives, holds, landingPages, links, offerVersions, publications, scriptRevisions } from '@/db/schema';
import { BlockedError, NotFoundError, ValidationError } from '@/lib/errors';
import { listActivity } from '@/server/core/activity';
import type { Ctx } from '@/server/core/context';
import {
  HOLD_SUBJECT_TYPES,
  activeHolds,
  assertNotHeld,
  holdDependents,
  listActiveHolds,
  listDependencies,
  listDependents,
  placeHold,
  releaseHolds,
  setDependencies,
} from '@/server/core/holds';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { createTestWorkspace, fixedClock } from '../helpers/factories';
import {
  createTestCampaign,
  createTestCreative,
  createTestLandingPage,
  createTestLandingPageVersion,
  createTestLink,
  createTestOfferVersion,
  createTestPresenterVersion,
  createTestProduct,
  createTestPublication,
  createTestScriptRevision,
} from '../helpers/records';

/** One campaign with two drafts that rely on different facts. */
async function world() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const { ctx } = await createTestWorkspace({ now: clock.now });
  const productId = await createTestProduct(ctx);
  const offerId = await createTestOfferVersion(ctx, productId);
  const campaignId = await createTestCampaign(ctx, productId);
  const tourId = await createTestCreative(ctx, campaignId, 'approved');
  const exampleId = await createTestCreative(ctx, campaignId, 'approved');
  const tourScript = await createTestScriptRevision(ctx, tourId, 'approved');
  const exampleScript = await createTestScriptRevision(ctx, exampleId, 'draft');
  const publicationId = await createTestPublication(ctx, campaignId, tourId, 'approved');
  return { ctx, clock, productId, offerId, campaignId, tourId, exampleId, tourScript, exampleScript, publicationId };
}

async function statusOf(
  ctx: Ctx,
  table: 'script' | 'publication' | 'campaign' | 'creative' | 'offer' | 'link' | 'page',
  id: string,
) {
  const t = {
    script: scriptRevisions,
    publication: publications,
    campaign: campaigns,
    creative: creatives,
    offer: offerVersions,
    link: links,
    page: landingPages,
  }[table];
  const rows = await ctx.db((tx) => tx.select({ status: t.status }).from(t).where(eq(t.id, id)));
  return rows[0]?.status;
}

function suite(label: string, postgres: boolean) {
  describe(`holds (${label})`, () => {
    useTestDb({ postgres });

    it('covers every holdable subject type of the contract', () => {
      expect(HOLD_SUBJECT_TYPES).toEqual(
        expect.arrayContaining([
          'offer_version',
          'script_revision',
          'creative',
          'publication',
          'landing_page',
          'landing_page_version',
          'link',
          'campaign',
          'presenter_version',
        ]),
      );
    });

    it('mirrors and restores the status of every holdable record type', async () => {
      const w = await world();
      const landingPageId = await createTestLandingPage(w.ctx, w.productId, w.offerId, 'published');
      const cases: [type: string, table: string, id: string, status: string][] = [
        ['product', 'products', w.productId, 'draft'],
        ['offer_version', 'offer_versions', w.offerId, 'approved'],
        ['script_revision', 'script_revisions', w.tourScript, 'approved'],
        ['creative', 'creatives', w.tourId, 'approved'],
        ['publication', 'publications', w.publicationId, 'approved'],
        ['landing_page', 'landing_pages', landingPageId, 'published'],
        [
          'landing_page_version',
          'landing_page_versions',
          await createTestLandingPageVersion(w.ctx, landingPageId, 'approved'),
          'approved',
        ],
        ['link', 'links', await createTestLink(w.ctx, 'active'), 'active'],
        ['campaign', 'campaigns', w.campaignId, 'active'],
        ['presenter_version', 'presenter_versions', await createTestPresenterVersion(w.ctx, 'approved'), 'approved'],
      ];
      expect(cases.map((c) => c[0]).sort()).toEqual([...HOLD_SUBJECT_TYPES].sort());

      const read = async (table: string, id: string) =>
        rowsOf<{ status: string }>(
          await w.ctx.db((tx) => tx.execute(sql`select status from ${sql.identifier(table)} where id = ${id}`)),
        )[0]?.status;

      w.clock.advance(60_000);
      for (const [type, table, id, status] of cases) {
        expect(await read(table, id)).toBe(status);
        const placed = await placeHold(w.ctx, {
          subjectType: type,
          subjectId: id,
          reasonCode: 'rights_revoked',
          reason: 'Rights revoked.',
          causedByType: 'rights_grant',
          causedById: 'rg_1',
        });
        expect(placed.hold.detail.previousStatus).toBe(status);
        expect(await read(table, id)).toBe('on_hold');
      }
      // Records that track their last change say when they were held.
      const [campaign] = await w.ctx.db((tx) => tx.select().from(campaigns).where(eq(campaigns.id, w.campaignId)));
      expect(campaign!.updatedAt.toISOString()).toBe(w.clock.now().toISOString());

      // "A revoked license pauses every dependent campaign": one release by cause undoes it all.
      const released = await releaseHolds(w.ctx, { causedByType: 'rights_grant', causedById: 'rg_1' }, 'License renewed.');
      expect(released).toHaveLength(cases.length);
      for (const [, table, id, status] of cases) expect(await read(table, id)).toBe(status);
    });

    it('places a hold once, mirrors it in the status and remembers the previous status', async () => {
      const w = await world();
      const input = {
        subjectType: 'script_revision',
        subjectId: w.tourScript,
        reasonCode: 'price_mismatch',
        reason: 'Checkout says $15, the approved offer says $12.',
        detail: { old: '$12.00', new: '$15.00' },
        causedByType: 'conflict',
        causedById: 'cfl_1',
      };
      const first = await placeHold(w.ctx, input);
      expect(first.created).toBe(true);
      expect(first.hold).toMatchObject({
        status: 'active',
        reasonCode: 'price_mismatch',
        detail: { old: '$12.00', new: '$15.00', previousStatus: 'approved' },
      });
      expect(await statusOf(w.ctx, 'script', w.tourScript)).toBe('on_hold');

      // The same hold again is the same hold.
      const second = await placeHold(w.ctx, { ...input, reason: 'Still mismatched.' });
      expect(second).toMatchObject({ created: false, hold: { id: first.hold.id, reason: input.reason } });
      const racing = await Promise.all([placeHold(w.ctx, input), placeHold(w.ctx, input), placeHold(w.ctx, input)]);
      expect(racing.every((r) => !r.created && r.hold.id === first.hold.id)).toBe(true);
      expect(await activeHolds(w.ctx, 'script_revision', w.tourScript)).toHaveLength(1);

      const trail = await listActivity(w.ctx, { subject: { type: 'script_revision', id: w.tourScript } });
      expect(trail.map((a) => a.action)).toEqual(['hold.placed']);

      await expect(assertNotHeld(w.ctx, 'script_revision', w.tourScript)).rejects.toMatchObject({
        code: 'held',
        message: 'On hold: Checkout says $15, the approved offer says $12.',
      });
      await expect(assertNotHeld(w.ctx, 'script_revision', w.tourScript)).rejects.toBeInstanceOf(BlockedError);
      await expect(assertNotHeld(w.ctx, 'script_revision', w.exampleScript)).resolves.toBeUndefined();
    });

    it('creates exactly one hold when the same hold is placed concurrently', async () => {
      const w = await world();
      const input = {
        subjectType: 'campaign',
        subjectId: w.campaignId,
        reasonCode: 'rights_revoked',
        reason: 'Voice license revoked.',
      };
      const results = await Promise.all(Array.from({ length: 5 }, () => placeHold(w.ctx, input)));
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.hold.id)).size).toBe(1);
      expect(await statusOf(w.ctx, 'campaign', w.campaignId)).toBe('on_hold');
      expect(results[0]!.hold.detail.previousStatus).toBe('active');
    });

    it('keeps a subject held until its last hold is released, then restores its status', async () => {
      const w = await world();
      await placeHold(w.ctx, {
        subjectType: 'publication',
        subjectId: w.publicationId,
        reasonCode: 'price_mismatch',
        reason: 'Price changed.',
        causedByType: 'conflict',
        causedById: 'cfl_1',
      });
      const second = await placeHold(w.ctx, {
        subjectType: 'publication',
        subjectId: w.publicationId,
        reasonCode: 'rights_revoked',
        reason: 'Sample rights revoked.',
        causedByType: 'rights_grant',
        causedById: 'rg_1',
      });
      // The second hold found the publication already on hold and carried the real status.
      expect(second.hold.detail.previousStatus).toBe('approved');
      expect(await activeHolds(w.ctx, 'publication', w.publicationId)).toHaveLength(2);

      const partly = await releaseHolds(w.ctx, { causedByType: 'conflict', causedById: 'cfl_1' }, 'Seller confirmed $12.');
      expect(partly).toHaveLength(1);
      expect(partly[0]).toMatchObject({ subjectId: w.publicationId, stillHeld: 1, restoredStatus: null });
      expect(partly[0]!.released[0]).toMatchObject({ status: 'released', releaseNote: 'Seller confirmed $12.' });
      expect(await statusOf(w.ctx, 'publication', w.publicationId)).toBe('on_hold');

      const fully = await releaseHolds(w.ctx, { subjectType: 'publication', subjectId: w.publicationId }, 'Rights renewed.');
      expect(fully[0]).toMatchObject({ stillHeld: 0, restoredStatus: 'approved' });
      expect(await statusOf(w.ctx, 'publication', w.publicationId)).toBe('approved');
      expect(await activeHolds(w.ctx, 'publication', w.publicationId)).toEqual([]);
      await expect(assertNotHeld(w.ctx, 'publication', w.publicationId)).resolves.toBeUndefined();

      // Nothing left to release.
      expect(await releaseHolds(w.ctx, { subjectType: 'publication', subjectId: w.publicationId }, 'again')).toEqual([]);
      // A released hold can be placed anew.
      const again = await placeHold(w.ctx, {
        subjectType: 'publication',
        subjectId: w.publicationId,
        reasonCode: 'price_mismatch',
        reason: 'Price changed again.',
        causedByType: 'conflict',
        causedById: 'cfl_1',
      });
      expect(again.created).toBe(true);
      expect(await statusOf(w.ctx, 'publication', w.publicationId)).toBe('on_hold');
    });

    it('releases one reason and leaves the others', async () => {
      const w = await world();
      await placeHold(w.ctx, { subjectType: 'creative', subjectId: w.tourId, reasonCode: 'budget', reason: 'No budget.' });
      await placeHold(w.ctx, {
        subjectType: 'creative',
        subjectId: w.tourId,
        reasonCode: 'claim_rejected',
        reason: 'Claim rejected.',
      });
      const released = await releaseHolds(
        w.ctx,
        { subjectType: 'creative', subjectId: w.tourId, reasonCode: 'budget' },
        'Budget approved.',
      );
      expect(released[0]).toMatchObject({ stillHeld: 1 });
      expect((await activeHolds(w.ctx, 'creative', w.tourId)).map((h) => h.reasonCode)).toEqual(['claim_rejected']);
      expect(await statusOf(w.ctx, 'creative', w.tourId)).toBe('on_hold');
    });

    it('releases what one cause placed on one subject, and never "everything" by accident', async () => {
      const w = await world();
      const byRights = { reasonCode: 'rights_revoked', reason: 'License revoked.', causedByType: 'rights_grant', causedById: 'rg_1' };
      await placeHold(w.ctx, { subjectType: 'creative', subjectId: w.tourId, ...byRights });
      await placeHold(w.ctx, { subjectType: 'creative', subjectId: w.exampleId, ...byRights });
      await placeHold(w.ctx, { subjectType: 'creative', subjectId: w.tourId, reasonCode: 'budget', reason: 'No budget.' });

      const released = await releaseHolds(
        w.ctx,
        { subjectType: 'creative', subjectId: w.tourId, causedByType: 'rights_grant', causedById: 'rg_1' },
        'Cleared for this clip only.',
      );
      expect(released.map((r) => [r.subjectId, r.released.length, r.stillHeld])).toEqual([[w.tourId, 1, 1]]);
      // The same cause still holds the other subject; the other reason still holds this one.
      expect((await activeHolds(w.ctx, 'creative', w.exampleId)).map((h) => h.reasonCode)).toEqual(['rights_revoked']);
      expect((await activeHolds(w.ctx, 'creative', w.tourId)).map((h) => h.reasonCode)).toEqual(['budget']);

      // A selector that names nothing is refused instead of matching every hold in the workspace.
      const nothing = { subjectType: '', subjectId: '' };
      await expect(releaseHolds(w.ctx, nothing, 'oops')).rejects.toBeInstanceOf(ValidationError);
      expect(await listActiveHolds(w.ctx)).toHaveLength(2);
    });

    it('records and replaces dependency lists', async () => {
      const w = await world();
      const dependent = { dependentType: 'script_revision', dependentId: w.tourScript };
      await setDependencies(w.ctx, dependent, [
        { type: 'claim', id: 'clm_six_pages' },
        { type: 'offer_field', id: w.offerId, key: 'price' },
        { type: 'offer_field', id: w.offerId, key: 'price' }, // duplicates collapse
      ]);
      expect(await listDependencies(w.ctx, dependent)).toEqual([
        { type: 'claim', id: 'clm_six_pages' },
        { type: 'offer_field', id: w.offerId, key: 'price' },
      ]);

      await setDependencies(w.ctx, dependent, [
        { type: 'claim', id: 'clm_six_pages' },
        { type: 'asset', id: 'ast_page4' },
      ]);
      expect(await listDependencies(w.ctx, dependent)).toEqual([
        { type: 'asset', id: 'ast_page4' },
        { type: 'claim', id: 'clm_six_pages' },
      ]);
      expect(await listDependents(w.ctx, { type: 'offer_field', id: w.offerId, key: 'price' })).toEqual([]);

      await setDependencies(w.ctx, dependent, []);
      expect(await listDependencies(w.ctx, dependent)).toEqual([]);
    });

    it('a change holds only what depends on it', async () => {
      const w = await world();
      const landingPageId = await createTestLandingPage(w.ctx, w.productId, w.offerId);
      const linkId = await createTestLink(w.ctx);
      const oldScript = await createTestScriptRevision(w.ctx, w.tourId, 'superseded');

      // The product tour states the price; the worked example only shows the layout.
      const price = { type: 'offer_field' as const, id: w.offerId, key: 'price' };
      await setDependencies(w.ctx, { dependentType: 'script_revision', dependentId: w.tourScript }, [
        price,
        { type: 'claim', id: 'clm_six_pages' },
      ]);
      await setDependencies(w.ctx, { dependentType: 'publication', dependentId: w.publicationId }, [price]);
      await setDependencies(w.ctx, { dependentType: 'landing_page', dependentId: landingPageId }, [price]);
      await setDependencies(w.ctx, { dependentType: 'script_revision', dependentId: oldScript }, [price]);
      await setDependencies(w.ctx, { dependentType: 'reply_draft', dependentId: 'rep_1' }, [price]);
      await setDependencies(w.ctx, { dependentType: 'script_revision', dependentId: w.exampleScript }, [
        { type: 'claim', id: 'clm_two_columns' },
        { type: 'offer_field', id: w.offerId, key: 'contents' },
      ]);

      const held = await holdDependents(w.ctx, price, {
        reasonCode: 'price_mismatch',
        reason: 'The approved planner is $12. The new checkout preview says $15.',
        detail: { old: 1200, new: 1500 },
      });

      expect(held.map((h) => `${h.subjectType}:${h.subjectId}`).sort()).toEqual(
        [
          `landing_page:${landingPageId}`,
          `publication:${w.publicationId}`,
          'reply_draft:rep_1',
          `script_revision:${w.tourScript}`,
        ].sort(),
      );
      expect(held.every((h) => h.created)).toBe(true);
      expect(held[0]!.hold).toMatchObject({ causedByType: 'offer_field', causedById: w.offerId, reasonCode: 'price_mismatch' });

      // Dependents are held …
      expect(await statusOf(w.ctx, 'script', w.tourScript)).toBe('on_hold');
      expect(await statusOf(w.ctx, 'publication', w.publicationId)).toBe('on_hold');
      expect(await statusOf(w.ctx, 'page', landingPageId)).toBe('on_hold');
      // … everything else is left alone: the other draft, the campaign, the creative, the
      // offer itself, an unrelated link, and a revision that was already superseded.
      expect(await statusOf(w.ctx, 'script', w.exampleScript)).toBe('draft');
      expect(await statusOf(w.ctx, 'campaign', w.campaignId)).toBe('active');
      expect(await statusOf(w.ctx, 'creative', w.tourId)).toBe('approved');
      expect(await statusOf(w.ctx, 'creative', w.exampleId)).toBe('approved');
      expect(await statusOf(w.ctx, 'offer', w.offerId)).toBe('approved');
      expect(await statusOf(w.ctx, 'link', linkId)).toBe('active');
      expect(await statusOf(w.ctx, 'script', oldScript)).toBe('superseded');
      expect(await listActiveHolds(w.ctx)).toHaveLength(4);
      expect(await listActiveHolds(w.ctx, { reasonCode: 'price_mismatch', subjectType: 'publication' })).toHaveLength(1);

      // Holding again (a retried job) adds nothing.
      const again = await holdDependents(w.ctx, price, { reasonCode: 'price_mismatch', reason: 'Same change.' });
      expect(again).toHaveLength(4);
      expect(again.every((h) => !h.created)).toBe(true);
      expect(await listActiveHolds(w.ctx)).toHaveLength(4);

      // A different field of the same offer holds a different set.
      const contents = await holdDependents(
        w.ctx,
        { type: 'offer_field', id: w.offerId, key: 'contents' },
        { reasonCode: 'source_changed', reason: 'Contents changed.' },
      );
      expect(contents.map((h) => h.subjectId)).toEqual([w.exampleScript]);

      // Releasing by cause undoes exactly what the price change held.
      const released = await releaseHolds(
        w.ctx,
        { causedByType: 'offer_field', causedById: w.offerId, reasonCode: 'price_mismatch' },
        'Owner confirmed the price.',
      );
      expect(released).toHaveLength(4);
      expect(await statusOf(w.ctx, 'script', w.tourScript)).toBe('approved');
      expect(await statusOf(w.ctx, 'publication', w.publicationId)).toBe('approved');
      expect(await statusOf(w.ctx, 'page', landingPageId)).toBe('published');
      expect(await statusOf(w.ctx, 'script', w.exampleScript)).toBe('on_hold');
      expect((await listActiveHolds(w.ctx)).map((h) => h.reasonCode)).toEqual(['source_changed']);
    });

    it('holds a whole offer when no field is named', async () => {
      const w = await world();
      await setDependencies(w.ctx, { dependentType: 'script_revision', dependentId: w.tourScript }, [
        { type: 'offer_field', id: w.offerId, key: 'price' },
      ]);
      await setDependencies(w.ctx, { dependentType: 'script_revision', dependentId: w.exampleScript }, [
        { type: 'offer_field', id: w.offerId, key: 'contents' },
      ]);
      const held = await holdDependents(
        w.ctx,
        { type: 'offer_field', id: w.offerId },
        { reasonCode: 'source_changed', reason: 'The source file changed.' },
      );
      expect(held.map((h) => h.subjectId).sort()).toEqual([w.tourScript, w.exampleScript].sort());
    });

    it('holds subjects that have no status to mirror, and refuses subjects that do not exist', async () => {
      const w = await world();
      const placed = await placeHold(w.ctx, {
        subjectType: 'experiment',
        subjectId: 'exp_1',
        reasonCode: 'tracking_lost',
        reason: 'Tracking lost.',
      });
      expect(placed.created).toBe(true);
      expect(placed.hold.detail).toEqual({});
      expect(
        (
          await placeHold(w.ctx, {
            subjectType: 'experiment',
            subjectId: 'exp_1',
            reasonCode: 'tracking_lost',
            reason: 'Tracking lost.',
          })
        ).created,
      ).toBe(false);
      await expect(assertNotHeld(w.ctx, 'experiment', 'exp_1')).rejects.toBeInstanceOf(BlockedError);
      const released = await releaseHolds(w.ctx, { subjectType: 'experiment', subjectId: 'exp_1' }, 'Tracking restored.');
      expect(released[0]).toMatchObject({ restoredStatus: null, stillHeld: 0 });

      await expect(
        placeHold(w.ctx, { subjectType: 'campaign', subjectId: 'cmp_missing', reasonCode: 'x', reason: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        placeHold(w.ctx, { subjectType: 'campaign', subjectId: w.campaignId, reasonCode: '', reason: 'x' }),
      ).rejects.toBeInstanceOf(ValidationError);

      // Another workspace cannot hold, see or release this workspace's records.
      const other = await createTestWorkspace();
      await expect(
        placeHold(other.ctx, { subjectType: 'campaign', subjectId: w.campaignId, reasonCode: 'x', reason: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await placeHold(w.ctx, { subjectType: 'campaign', subjectId: w.campaignId, reasonCode: 'x', reason: 'x' });
      expect(await activeHolds(other.ctx, 'campaign', w.campaignId)).toEqual([]);
      expect(await releaseHolds(other.ctx, { subjectType: 'campaign', subjectId: w.campaignId }, 'not mine')).toEqual([]);
      expect(await statusOf(w.ctx, 'campaign', w.campaignId)).toBe('on_hold');
    });

    it('does not put back a status that someone changed while the subject was held', async () => {
      const w = await world();
      await placeHold(w.ctx, {
        subjectType: 'script_revision',
        subjectId: w.tourScript,
        reasonCode: 'price_mismatch',
        reason: 'Price changed.',
      });
      // A corrected revision replaced this one in the meantime.
      await w.ctx.db((tx) =>
        tx.update(scriptRevisions).set({ status: 'superseded' }).where(eq(scriptRevisions.id, w.tourScript)),
      );
      const released = await releaseHolds(w.ctx, { subjectType: 'script_revision', subjectId: w.tourScript }, 'Resolved.');
      expect(released[0]).toMatchObject({ restoredStatus: null });
      expect(await statusOf(w.ctx, 'script', w.tourScript)).toBe('superseded');
      const rows = await w.ctx.db((tx) =>
        tx
          .select()
          .from(holds)
          .where(and(eq(holds.workspaceId, w.ctx.workspaceId), eq(holds.status, 'active'))),
      );
      expect(rows).toEqual([]);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
