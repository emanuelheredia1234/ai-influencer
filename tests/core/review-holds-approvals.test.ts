import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { publications } from '@/db/schema';
import { isAppError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { listActivity } from '@/server/core/activity';
import { decideApproval, expireApprovals, getValidApproval, requestApproval } from '@/server/core/approvals';
import { listAttention, resolveAttention, upsertAttention } from '@/server/core/attention';
import { approveBudget, getBudgetSummary, releaseReservation, reserveCost, settleCost } from '@/server/core/budget';
import type { Ctx } from '@/server/core/context';
import { activeHolds, placeHold, releaseHolds } from '@/server/core/holds';
import { clearStop, raiseStop } from '@/server/core/policy';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asPublic, asRole, createTestWorkspace, fixedClock } from '../helpers/factories';
import { createTestCampaign, createTestCreative, createTestProduct, createTestPublication } from '../helpers/records';

/*
 * Cases for holds, stops, approvals and who may change them that came out of an adversarial
 * review.
 */

async function world() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const { ctx } = await createTestWorkspace({ now: clock.now });
  const productId = await createTestProduct(ctx);
  const campaignId = await createTestCampaign(ctx, productId);
  const creativeId = await createTestCreative(ctx, campaignId, 'approved');
  const publicationId = await createTestPublication(ctx, campaignId, creativeId, 'approved');
  return { ctx, clock, campaignId, publicationId };
}

async function publicationStatus(ctx: Ctx, id: string): Promise<string | undefined> {
  const rows = await ctx.db((tx) => tx.select({ status: publications.status }).from(publications).where(eq(publications.id, id)));
  return rows[0]?.status;
}

function suite(label: string, postgres: boolean) {
  describe(`review: holds and approvals (${label})`, () => {
    useTestDb({ postgres });

    /*
     * A subject's status can change while it is held (its approval is withdrawn). A hold
     * placed after that saves the newer status, and that is the one to go back to, whichever
     * hold happens to be released last: a publication moved to `draft` must not come back as
     * `approved`.
     */
    it('restores the status a subject had when it was last put on hold, not an older one', async () => {
      const w = await world();
      const subject = { subjectType: 'publication', subjectId: w.publicationId };
      await placeHold(w.ctx, {
        ...subject,
        reasonCode: 'price_mismatch',
        reason: 'The checkout price changed.',
        causedByType: 'offer_field',
        causedById: 'offer_1',
      });
      // Its approval is withdrawn while the price question is still open: back to draft.
      await w.ctx.db((tx) => tx.update(publications).set({ status: 'draft' }).where(eq(publications.id, w.publicationId)));
      w.clock.advance(1000);
      await placeHold(w.ctx, {
        ...subject,
        reasonCode: 'rights_revoked',
        reason: 'The music license was revoked.',
        causedByType: 'rights_grant',
        causedById: 'rg_1',
      });

      await releaseHolds(w.ctx, { causedByType: 'rights_grant', causedById: 'rg_1' }, 'License renewed.');
      expect(await publicationStatus(w.ctx, w.publicationId)).toBe('on_hold');
      await releaseHolds(w.ctx, { causedByType: 'offer_field', causedById: 'offer_1' }, 'Price confirmed.');

      expect(await activeHolds(w.ctx, 'publication', w.publicationId)).toEqual([]);
      expect(await publicationStatus(w.ctx, w.publicationId)).toBe('draft');
    });

    /*
     * Clearing a stop releases the hold the stop itself placed. A hold that something else
     * placed on the same subject with the same reason code (a dependency hold whose cause is
     * still open) stays.
     */
    it('clearing a stop releases the hold the stop placed and nothing else', async () => {
      const w = await world();
      const subject = { type: 'publication', id: w.publicationId };
      await placeHold(w.ctx, {
        subjectType: subject.type,
        subjectId: subject.id,
        reasonCode: 'price_conflict',
        reason: 'This post states the old price.',
        causedByType: 'offer_field',
        causedById: 'offer_1',
      });
      await raiseStop(w.ctx, {
        code: 'price_conflict',
        title: 'Conflicting prices',
        body: 'File says $12, checkout says $15.',
        subject,
      });
      expect(await activeHolds(w.ctx, subject.type, subject.id)).toHaveLength(2);

      await clearStop(w.ctx, { code: 'price_conflict', subject }, 'The owner has seen it.');

      const left = await activeHolds(w.ctx, subject.type, subject.id);
      expect(left.map((h) => h.causedByType)).toEqual(['offer_field']);
      expect(await publicationStatus(w.ctx, subject.id)).toBe('on_hold');
    });

    /*
     * `raiseStop` is idempotent per code and subject, also for a stop WITHOUT a subject: a
     * recurring check that keeps raising it must not flood the activity log.
     */
    it('records a repeated stop without a subject once', async () => {
      const { ctx } = await world();
      const stop = { code: 'unexplained_spend', title: 'Unexplained spend', body: 'A bill arrived that matches no job.' };
      for (let i = 0; i < 3; i++) await raiseStop(ctx, stop);
      const entries = (await listActivity(ctx)).filter((a) => a.action === 'stop.raised');
      expect(entries).toHaveLength(1);
    });

    /*
     * An approval covers the total cost that was shown to the owner. The same content at a
     * higher cost is a new request: the owner approved $2.50, so the work cannot proceed at
     * $25 on that approval (REQUIREMENTS W2: spend increases need the owner).
     */
    it('an approval given at one cost does not cover the same content at a higher cost', async () => {
      const { ctx } = await world();
      const subject = { subjectType: 'render', subjectId: 'rnd_review_1' };
      const hash = contentHash({ script: 'scr_1', presenter: 'pv_1' });
      const cheap = await requestApproval(ctx, { ...subject, contentHash: hash, binding: { script: 'scr_1' }, costMinor: 250 });
      await decideApproval(ctx, cheap.id, 'approved');

      // The quote changed; the content did not.
      const dear = await requestApproval(ctx, { ...subject, contentHash: hash, binding: { script: 'scr_1' }, costMinor: 2500 });
      const stillValid = await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash);

      expect({ answered: dear.status, costOnRecord: dear.costMinor, oldApprovalStillValid: stillValid !== null }).toEqual({
        answered: 'requested',
        costOnRecord: 2500,
        oldApprovalStillValid: false,
      });
    });

    /*
     * When a request for a newer version supersedes an older one, the expiry is a state change
     * like any other: it gets an `approval.expired` trail entry, and the old REVIEW item,
     * which points at a version that no longer exists, leaves the owner's queue even when the
     * new request brings no item of its own.
     */
    it('logs a superseded request as expired and takes its review item out of the queue', async () => {
      const { ctx } = await world();
      const subject = { subjectType: 'publication', subjectId: 'pub_review_superseded' };
      await requestApproval(ctx, {
        ...subject,
        contentHash: 'v1',
        binding: {},
        attention: { title: 'Review post, version 1', body: 'x', actionLabel: 'Open', actionHref: '/app/publish' },
      });
      await requestApproval(ctx, { ...subject, contentHash: 'v2', binding: {} });

      const trail = (await listActivity(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } })).map(
        (a) => a.action,
      );
      const queue = (await listAttention(ctx)).map((a) => a.title);
      expect({ expiryLogged: trail.includes('approval.expired'), staleReviewItems: queue }).toEqual({
        expiryLogged: true,
        staleReviewItems: [],
      });
    });

    /*
     * Defence in depth: every core function that moves money or places or lifts a stop refuses
     * an anonymous visitor's context (`publicCtx`) and a read-only member by itself, so a
     * domain function that forgets its own check cannot open them up.
     */
    it('refuses anonymous and read-only actors in every core function that changes state', async () => {
      const w = await world();
      await approveBudget(w.ctx, { period: '2026-12', capMinor: 1000, fixedMinor: 0 });
      const quote = { provider: 'ffmpeg-local', unitMinor: 250, units: 1 };
      const visitor = asPublic(w.ctx);
      const viewer = asRole(w.ctx, 'viewer');
      const subject = { subjectType: 'publication', subjectId: w.publicationId };

      const allowed: string[] = [];
      const attempt = async (name: string, run: () => Promise<unknown>): Promise<void> => {
        try {
          await run();
          allowed.push(name);
        } catch (error) {
          if (!isAppError(error) || error.code !== 'forbidden') throw error;
        }
      };
      const reservation = async (taskKey: string) => {
        const reserved = await reserveCost(w.ctx, { taskKey, purpose: taskKey, estimateMaxMinor: 100, quote });
        if (!reserved.ok) throw new Error('expected a reservation');
        return reserved.reservation.id;
      };

      await attempt('viewer: reserveCost', () =>
        reserveCost(viewer, { taskKey: 'viewer', purpose: 'x', estimateMaxMinor: 100, quote }),
      );
      const toSettle = await reservation('settle');
      await attempt('public: settleCost', () => settleCost(visitor, toSettle, { actualMinor: 100 }));
      const toRelease = await reservation('release');
      await attempt('public: releaseReservation', () => releaseReservation(visitor, toRelease, 'x'));

      await attempt('public: placeHold', () => placeHold(visitor, { ...subject, reasonCode: 'x', reason: 'x' }));
      await placeHold(w.ctx, { ...subject, reasonCode: 'price_mismatch', reason: 'Price changed.' });
      await attempt('public: releaseHolds', () => releaseHolds(visitor, subject, 'x'));
      await attempt('public: raiseStop', () => raiseStop(visitor, { code: 'x', title: 'x', body: 'x' }));

      const approval = await requestApproval(w.ctx, { ...subject, contentHash: 'h1', binding: {} });
      await decideApproval(w.ctx, approval.id, 'approved');
      await attempt('public: expireApprovals', () => expireApprovals(visitor, subject.subjectType, subject.subjectId, 'x'));

      await upsertAttention(w.ctx, {
        kind: 'held',
        code: 'price_mismatch',
        title: 'Price mismatch',
        body: 'x',
        actionLabel: 'Review',
        actionHref: '/app',
        dedupeKey: 'review:authz',
      });
      await attempt('public: resolveAttention', () => resolveAttention(visitor, 'review:authz', 'dismissed'));

      expect(allowed).toEqual([]);
      expect(await getBudgetSummary(w.ctx)).toMatchObject({ spentMinor: 0, reservedMinor: 200 });
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
