import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { approvals } from '@/db/schema';
import { BlockedError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { DAY, HOUR } from '@/lib/time';
import { listActivity } from '@/server/core/activity';
import {
  approvalAttentionKey,
  decideApproval,
  expireApprovals,
  getValidApproval,
  listApprovals,
  requestApproval,
  requireValidApproval,
} from '@/server/core/approvals';
import { listAttention } from '@/server/core/attention';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asRole, asSystem, createTestWorkspace, fixedClock } from '../helpers/factories';

/** What a publication approval is bound to (REQUIREMENTS D3). */
const post = {
  postText: 'Preview Monday Map and see the full $12 planner.',
  renderHash: 'sha256:aaa',
  connectedAccountId: 'acct_1',
  linkId: 'lnk_1',
  scheduledAt: '2026-12-12T16:00:00.000Z',
  disclosure: { aiGenerated: true, commercial: 'own_brand', onScreenLabel: 'Ad for Monday Map • AI presenter' },
};

async function setup() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  const subject = { subjectType: 'publication', subjectId: `pub_${Math.random().toString(36).slice(2, 10)}` };
  return { ...ws, clock, subject };
}

function suite(label: string, postgres: boolean) {
  describe(`approvals (${label})`, () => {
    useTestDb({ postgres });

    it('binds an approval to one exact version', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const request = await requestApproval(asRole(ctx, 'editor'), {
        ...subject,
        contentHash: hash,
        binding: post,
        costMinor: 250,
        note: 'First release',
      });
      expect(request).toMatchObject({ status: 'requested', contentHash: hash, costMinor: 250, binding: post, decidedBy: null });

      // Requested is not approved.
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).toBeNull();
      await expect(requireValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).rejects.toMatchObject({
        code: 'not_approved',
      });

      // Only the owner decides.
      await expect(decideApproval(asRole(ctx, 'editor'), request.id, 'approved')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(decideApproval(asRole(ctx, 'viewer'), request.id, 'approved')).rejects.toBeInstanceOf(ForbiddenError);
      const approved = await decideApproval(ctx, request.id, 'approved', 'Looks right.');
      expect(approved).toMatchObject({ status: 'approved', decidedBy: ctx.actor.id, note: 'Looks right.' });
      expect(approved.decidedAt?.toISOString()).toBe('2026-12-10T18:00:00.000Z');

      expect((await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash))?.id).toBe(request.id);
      expect((await requireValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).id).toBe(request.id);

      // Any material edit changes the hash, and the approval does not cover it.
      for (const edit of [
        { ...post, postText: 'Preview Monday Map and see the full $15 planner.' },
        { ...post, renderHash: 'sha256:bbb' },
        { ...post, connectedAccountId: 'acct_2' },
        { ...post, linkId: 'lnk_2' },
        { ...post, scheduledAt: '2026-12-13T16:00:00.000Z' },
        { ...post, disclosure: { ...post.disclosure, onScreenLabel: 'Monday Map' } },
      ]) {
        expect(contentHash(edit)).not.toBe(hash);
        expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, contentHash(edit))).toBeNull();
      }
      // Nor does it cover another subject with the same content.
      expect(await getValidApproval(ctx, subject.subjectType, 'pub_other', hash)).toBeNull();
      // Key order is not an edit.
      const reordered = Object.fromEntries(Object.entries(post).reverse());
      expect((await getValidApproval(ctx, subject.subjectType, subject.subjectId, contentHash(reordered)))?.id).toBe(request.id);

      const trail = await listActivity(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } });
      expect(trail.map((a) => a.action)).toEqual(['approval.approved', 'approval.requested']);
    });

    it('returns the existing request when the same version is requested again', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const first = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      const second = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      expect(second.id).toBe(first.id);

      const racing = await Promise.all(
        Array.from({ length: 5 }, () => requestApproval(ctx, { ...subject, contentHash: hash, binding: post })),
      );
      expect(new Set(racing.map((a) => a.id))).toEqual(new Set([first.id]));

      // A retried job asking again after the owner approved does not undo the approval.
      await decideApproval(ctx, first.id, 'approved');
      const afterApproval = await requestApproval(asSystem(ctx), { ...subject, contentHash: hash, binding: post });
      expect(afterApproval).toMatchObject({ id: first.id, status: 'approved' });
      expect(await listApprovals(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } })).toHaveLength(1);
    });

    it('expires the previous approval when a new version is requested', async () => {
      const { ctx, subject } = await setup();
      const v1 = contentHash(post);
      const v2 = contentHash({ ...post, postText: 'See the layout before you buy.' });
      const first = await requestApproval(ctx, { ...subject, contentHash: v1, binding: post });
      await decideApproval(ctx, first.id, 'approved');

      const second = await requestApproval(ctx, {
        ...subject,
        contentHash: v2,
        binding: { ...post, postText: 'See the layout before you buy.' },
      });
      expect(second.id).not.toBe(first.id);
      expect(second.status).toBe('requested');

      const history = await listApprovals(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } });
      expect(history.find((a) => a.id === first.id)).toMatchObject({
        status: 'expired',
        expiredReason: 'Superseded by a newer version',
      });
      // The old approval does not come back, even for the content it was given for.
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, v1)).toBeNull();
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, v2)).toBeNull();
      await expect(decideApproval(ctx, first.id, 'approved')).rejects.toBeInstanceOf(ConflictError);

      // Editing back to the old text needs a fresh approval too.
      const third = await requestApproval(ctx, { ...subject, contentHash: v1, binding: post });
      expect(third.id).not.toBe(first.id);
      expect(third.status).toBe('requested');
      expect(
        await listApprovals(ctx, { subject: { type: subject.subjectType, id: subject.subjectId }, status: 'expired' }),
      ).toHaveLength(2);
    });

    it('keeps one live approval per subject when different versions are requested at once', async () => {
      const { ctx, subject } = await setup();
      const hashes = ['v1', 'v2', 'v3', 'v4'].map((v) => contentHash({ ...post, postText: v }));
      const results = await Promise.all(hashes.map((h) => requestApproval(ctx, { ...subject, contentHash: h, binding: {} })));
      expect(results).toHaveLength(4);
      const live = (await listApprovals(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } })).filter(
        (a) => a.status === 'requested' || a.status === 'approved',
      );
      expect(live).toHaveLength(1);
    });

    it('expireApprovals ends a request or an approval, with the reason', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const request = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      await decideApproval(ctx, request.id, 'approved');
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).not.toBeNull();

      const expired = await expireApprovals(
        ctx,
        subject.subjectType,
        subject.subjectId,
        'Checkout price changed from $12 to $15',
      );
      expect(expired.map((a) => a.id)).toEqual([request.id]);
      expect(expired[0]).toMatchObject({ status: 'expired', expiredReason: 'Checkout price changed from $12 to $15' });
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).toBeNull();
      await expect(requireValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).rejects.toBeInstanceOf(BlockedError);

      // Nothing live is left; calling it again does nothing and logs nothing.
      expect(await expireApprovals(ctx, subject.subjectType, subject.subjectId, 'again')).toEqual([]);
      const trail = await listActivity(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } });
      expect(trail.filter((a) => a.action === 'approval.expired')).toHaveLength(1);

      // The same content can be approved afresh.
      const fresh = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      expect(fresh.id).not.toBe(request.id);
      await decideApproval(ctx, fresh.id, 'approved');
      expect((await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash))?.id).toBe(fresh.id);
    });

    it('lets an approval lapse at its expiry time', async () => {
      const { ctx, clock, subject } = await setup();
      const hash = contentHash(post);
      await expect(
        requestApproval(ctx, { ...subject, contentHash: hash, binding: post, expiresAt: new Date(clock.now().getTime() - 1) }),
      ).rejects.toBeInstanceOf(ValidationError);

      const request = await requestApproval(ctx, {
        ...subject,
        contentHash: hash,
        binding: post,
        expiresAt: new Date(clock.now().getTime() + DAY),
      });
      await decideApproval(ctx, request.id, 'approved');
      clock.advance(DAY - 1);
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).not.toBeNull();
      clock.advance(1);
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).toBeNull();

      // Asking again after it lapsed starts a new request instead of reviving the old one.
      const renewed = await requestApproval(ctx, {
        ...subject,
        contentHash: hash,
        binding: post,
        expiresAt: new Date(clock.now().getTime() + HOUR),
      });
      expect(renewed.id).not.toBe(request.id);
      expect((await listApprovals(ctx, { status: 'expired' })).find((a) => a.id === request.id)?.expiredReason).toBe(
        'Approval window ended',
      );

      // A request nobody decided in time cannot be approved late.
      clock.advance(HOUR);
      await expect(decideApproval(ctx, renewed.id, 'approved')).rejects.toMatchObject({ code: 'approval_expired' });
      const [row] = await ctx.db((tx) => tx.select().from(approvals).where(eq(approvals.id, renewed.id)));
      expect(row?.status).toBe('expired');
      // Both lapses are on the trail, each with the approval it ended.
      const lapses = (await listActivity(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } })).filter(
        (a) => a.action === 'approval.expired',
      );
      expect(lapses.map((a) => a.detail)).toEqual([
        { approvalIds: [renewed.id], reason: 'Approval window ended' },
        { approvalIds: [request.id], reason: 'Approval window ended' },
      ]);
    });

    it('covers work only up to the cost the owner approved', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const request = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post, costMinor: 250 });
      await decideApproval(ctx, request.id, 'approved');
      const valid = (costMinor?: number) =>
        getValidApproval(ctx, subject.subjectType, subject.subjectId, hash, { costMinor }).then((a) => a?.id ?? null);

      expect(await valid()).toBe(request.id);
      expect(await valid(250)).toBe(request.id);
      expect(await valid(251)).toBeNull();
      await expect(
        requireValidApproval(ctx, subject.subjectType, subject.subjectId, hash, { costMinor: 251 }),
      ).rejects.toMatchObject({ code: 'not_approved' });

      // The same content for less is still the approved version.
      const cheaper = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post, costMinor: 100 });
      expect(cheaper).toMatchObject({ id: request.id, status: 'approved', costMinor: 250 });
      // An approval that showed no cost approves no cost.
      const free = await requestApproval(ctx, { subjectType: 'script_revision', subjectId: 'scr_free', contentHash: 'h', binding: {} });
      await decideApproval(ctx, free.id, 'approved');
      expect(await getValidApproval(ctx, 'script_revision', 'scr_free', 'h', { costMinor: 1 })).toBeNull();
      expect(await getValidApproval(ctx, 'script_revision', 'scr_free', 'h', { costMinor: 0 })).not.toBeNull();
      // Amounts the columns cannot hold are bad input, not a database error.
      await expect(
        requestApproval(ctx, { ...subject, contentHash: hash, binding: post, costMinor: 3_000_000_000 }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('records a rejection, and deciding twice is safe', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const request = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      const rejected = await decideApproval(ctx, request.id, 'rejected', 'The claim on scene 2 is not supported.');
      expect(rejected).toMatchObject({ status: 'rejected', note: 'The claim on scene 2 is not supported.' });
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).toBeNull();

      expect((await decideApproval(ctx, request.id, 'rejected')).id).toBe(request.id);
      await expect(decideApproval(ctx, request.id, 'approved')).rejects.toBeInstanceOf(ConflictError);
      await expect(decideApproval(ctx, 'apr_missing', 'approved')).rejects.toBeInstanceOf(NotFoundError);
      const trail = await listActivity(ctx, { subject: { type: subject.subjectType, id: subject.subjectId } });
      expect(trail.filter((a) => a.action === 'approval.rejected')).toHaveLength(1);

      // The owner may be asked again for the same version.
      const again = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      expect(again.id).not.toBe(request.id);
    });

    it('puts a REVIEW item in the queue and closes it on decision', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      const attention = {
        title: 'Next video test',
        body: 'Review one new storyboard before paying for a render.',
        actionLabel: 'Open storyboard',
        actionHref: '/app/campaigns/cmp_1/creatives/crv_1',
        campaignId: 'cmp_1',
      };
      const request = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post, costMinor: 250, attention });
      let queue = await listAttention(ctx);
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({
        kind: 'review',
        code: 'approval_request',
        title: 'Next video test',
        actionLabel: 'Open storyboard',
        campaignId: 'cmp_1',
        dedupeKey: approvalAttentionKey(subject.subjectType, subject.subjectId),
      });

      await decideApproval(ctx, request.id, 'approved');
      expect(await listAttention(ctx)).toHaveLength(0);

      // A new version reopens the same item; expiring it closes it again.
      await requestApproval(ctx, { ...subject, contentHash: contentHash({ ...post, postText: 'v2' }), binding: {}, attention });
      queue = await listAttention(ctx);
      expect(queue).toHaveLength(1);
      await expireApprovals(ctx, subject.subjectType, subject.subjectId, 'Offer changed');
      expect(await listAttention(ctx)).toHaveLength(0);
    });

    it('validates requests and keeps workspaces apart', async () => {
      const { ctx, subject } = await setup();
      const hash = contentHash(post);
      await expect(
        requestApproval(asRole(ctx, 'viewer'), { ...subject, contentHash: hash, binding: post }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(requestApproval(ctx, { ...subject, contentHash: '', binding: post })).rejects.toBeInstanceOf(ValidationError);
      await expect(requestApproval(ctx, { ...subject, contentHash: hash, binding: post, costMinor: -1 })).rejects.toBeInstanceOf(
        ValidationError,
      );

      const request = await requestApproval(ctx, { ...subject, contentHash: hash, binding: post });
      await decideApproval(ctx, request.id, 'approved');
      const other = await createTestWorkspace();
      expect(await getValidApproval(other.ctx, subject.subjectType, subject.subjectId, hash)).toBeNull();
      await expect(decideApproval(other.ctx, request.id, 'rejected')).rejects.toBeInstanceOf(NotFoundError);
      expect(await expireApprovals(other.ctx, subject.subjectType, subject.subjectId, 'not mine')).toEqual([]);
      expect(await getValidApproval(ctx, subject.subjectType, subject.subjectId, hash)).not.toBeNull();
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
