import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { accessLog } from '@/db/schema';
import { ForbiddenError } from '@/lib/errors';
import { listAccessLog, listActivity, logAccess, logActivity } from '@/server/core/activity';
import {
  countOpenAttention,
  listAttention,
  resolveAttention,
  resolveAttentionById,
  upsertAttention,
  type AttentionInput,
} from '@/server/core/attention';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asPublic, asRole, asSystem, createTestWorkspace, fixedClock } from '../helpers/factories';

async function setup() {
  const clock = fixedClock('2026-12-10T18:00:00.000Z');
  const ws = await createTestWorkspace({ now: clock.now });
  return { ...ws, clock };
}

function suite(label: string, postgres: boolean) {
  describe(`activity and access log (${label})`, () => {
    useTestDb({ postgres });

    it('records who did what, and traces an order by its id', async () => {
      const { ctx, clock, user } = await setup();
      const order = 'ord_mm001';
      await logActivity(ctx, {
        workflow: 'commerce',
        action: 'checkout.started',
        summary: 'Checkout started for $12.00.',
        orderId: order,
        productId: 'prod_1',
      });
      clock.advance(1000);
      await logActivity(asSystem(ctx), {
        workflow: 'commerce',
        action: 'order.paid',
        summary: 'Order MM-001 paid.',
        orderId: order,
        subjectType: 'order',
        subjectId: order,
        detail: { amountMinor: 1200 },
      });
      clock.advance(1000);
      await logActivity(asSystem(ctx), {
        workflow: 'commerce',
        action: 'delivery.issued',
        summary: 'Download link issued.',
        orderId: order,
      });
      await logActivity(ctx, {
        workflow: 'creative',
        action: 'script.approved',
        summary: 'Script approved.',
        campaignId: 'cmp_1',
        subjectType: 'script_revision',
        subjectId: 'scr_1',
      });

      const trace = await listActivity(ctx, { orderId: order });
      expect(trace.map((a) => a.action)).toEqual(['delivery.issued', 'order.paid', 'checkout.started']);
      expect(trace[2]).toMatchObject({
        actorType: 'user',
        actorId: user.id,
        workflow: 'commerce',
        productId: 'prod_1',
        detail: {},
      });
      expect(trace[1]).toMatchObject({
        actorType: 'system',
        actorId: null,
        subjectType: 'order',
        subjectId: order,
        detail: { amountMinor: 1200 },
      });
      expect(trace[1]!.createdAt.toISOString()).toBe('2026-12-10T18:00:01.000Z');

      expect((await listActivity(ctx, { subject: { type: 'order', id: order } })).map((a) => a.action)).toEqual(['order.paid']);
      expect((await listActivity(ctx, { campaignId: 'cmp_1' })).map((a) => a.action)).toEqual(['script.approved']);
      expect((await listActivity(ctx, { productId: 'prod_1' })).map((a) => a.action)).toEqual(['checkout.started']);
      expect((await listActivity(ctx, { workflow: 'creative' })).map((a) => a.action)).toEqual(['script.approved']);
      expect(await listActivity(ctx)).toHaveLength(4);
      expect(await listActivity(asRole(ctx, 'viewer'))).toHaveLength(4);
      await expect(listActivity(asPublic(ctx))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('keeps entries written at the same instant in the order they were written, across pages', async () => {
      const { ctx } = await setup();
      // The clock does not move: every entry has the same timestamp.
      for (let step = 1; step <= 7; step++) {
        await logActivity(ctx, { workflow: 'system', action: `step.${step}`, summary: `Step ${step}` });
      }
      const all = await listActivity(ctx);
      expect(all.map((a) => a.action)).toEqual(['step.7', 'step.6', 'step.5', 'step.4', 'step.3', 'step.2', 'step.1']);

      const page1 = await listActivity(ctx, { limit: 3 });
      const page2 = await listActivity(ctx, { limit: 3, before: page1.at(-1)!.id });
      const page3 = await listActivity(ctx, { limit: 3, before: page2.at(-1)!.id });
      expect([...page1, ...page2, ...page3].map((a) => a.action)).toEqual(all.map((a) => a.action));
      expect(await listActivity(ctx, { before: page3.at(-1)!.id })).toEqual([]);
      // A cursor from another workspace matches nothing.
      const other = await setup();
      expect(await listActivity(other.ctx, { before: page1[0]!.id })).toEqual([]);
    });

    it('writes the entry in the caller transaction and keeps workspaces apart', async () => {
      const a = await setup();
      const b = await setup();
      await expect(
        a.ctx.db(async () => {
          await logActivity(a.ctx, { workflow: 'system', action: 'will.rollback', summary: 'Never happened.' });
          throw new Error('the change failed');
        }),
      ).rejects.toThrow('the change failed');
      expect(await listActivity(a.ctx)).toEqual([]);

      await logActivity(a.ctx, { workflow: 'system', action: 'a.only', summary: 'x'.repeat(900) });
      expect(await listActivity(b.ctx)).toEqual([]);
      const [entry] = await listActivity(a.ctx);
      expect(entry!.summary).toHaveLength(500);
      expect(entry!.summary.endsWith('…')).toBe(true);
    });

    it('records access decisions in a transaction of its own', async () => {
      const { ctx, clock } = await setup();
      // No scope is open here.
      await logAccess(
        {
          workspaceId: ctx.workspaceId,
          actorType: 'user',
          actorId: ctx.actor.id,
          resourceType: 'asset',
          resourceId: 'ast_1',
          action: 'download',
          decision: 'deny',
          reason: 'cross_workspace',
        },
        { now: clock.now() },
      );
      await logAccess({
        workspaceId: ctx.workspaceId,
        actorType: 'user',
        actorId: ctx.actor.id,
        resourceType: 'asset',
        resourceId: 'ast_2',
        action: 'download',
        decision: 'allow',
        reason: 'same_workspace',
      });
      await logAccess({
        workspaceId: null,
        actorType: 'public',
        actorId: null,
        resourceType: 'asset',
        resourceId: 'ast_1',
        action: 'public_read',
        decision: 'deny',
        reason: 'not_public',
      });

      // Inside a workspace scope it would have to nest scopes, so it refuses.
      await expect(
        ctx.db(() =>
          logAccess({
            workspaceId: ctx.workspaceId,
            actorType: 'user',
            actorId: null,
            resourceType: 'asset',
            resourceId: 'ast_3',
            action: 'download',
            decision: 'deny',
            reason: 'x',
          }),
        ),
      ).rejects.toThrow('outside any database scope');
      // Inside a system scope it would join that transaction and share its fate, so it
      // refuses there as well.
      await expect(
        withSystem(() =>
          logAccess({
            workspaceId: ctx.workspaceId,
            actorType: 'system',
            actorId: null,
            resourceType: 'asset',
            resourceId: 'ast_4',
            action: 'render',
            decision: 'allow',
            reason: 'same_workspace',
          }),
        ),
      ).rejects.toThrow('outside any database scope');

      const mine = await listAccessLog(ctx);
      expect(mine.map((e) => e.resourceId).sort()).toEqual(['ast_1', 'ast_2']);
      expect(await listAccessLog(ctx, { decision: 'deny' })).toMatchObject([
        { resourceId: 'ast_1', reason: 'cross_workspace', action: 'download' },
      ]);
      expect((await listAccessLog(ctx, { decision: 'deny' }))[0]!.createdAt.toISOString()).toBe('2026-12-10T18:00:00.000Z');
      expect(await listAccessLog(ctx, { resourceType: 'asset', resourceId: 'ast_2' })).toHaveLength(1);
      await expect(listAccessLog(asRole(ctx, 'editor'))).rejects.toBeInstanceOf(ForbiddenError);

      const anonymous = await withSystem((tx) => tx.select().from(accessLog).where(eq(accessLog.reason, 'not_public')));
      expect(anonymous.some((e) => e.workspaceId === null && e.actorType === 'public')).toBe(true);
      const other = await setup();
      expect(await listAccessLog(other.ctx)).toEqual([]);
    });
  });

  describe(`attention queue (${label})`, () => {
    useTestDb({ postgres });

    const priceMismatch: AttentionInput = {
      kind: 'held',
      code: 'price_mismatch',
      title: 'Price mismatch',
      body: 'The approved planner is $12. The new checkout preview says $15. Two drafts mention the old price.',
      actionLabel: 'Review evidence',
      actionHref: '/app/products/prod_1',
      dedupeKey: 'price_mismatch:prod_1',
      productId: 'prod_1',
    };
    const nextTest: AttentionInput = {
      kind: 'review',
      code: 'next_video_test',
      title: 'Next video test',
      body: 'Worked examples earned $98.50 after direct costs. Review one new storyboard before paying for a render.',
      actionLabel: 'Open storyboard',
      actionHref: '/app/campaigns/cmp_1',
      dedupeKey: 'next_video_test:cmp_1',
      campaignId: 'cmp_1',
    };
    const unassigned: AttentionInput = {
      kind: 'done',
      code: 'unassigned_orders',
      title: 'Two orders left unassigned',
      body: 'The ledger includes both paid orders. The system found no supported source link for either purchase.',
      actionLabel: 'Check attribution',
      actionHref: '/app/revenue',
      dedupeKey: 'unassigned_orders:2026-12',
    };

    it('shows held items first, then review, then done', async () => {
      const { ctx, clock } = await setup();
      await upsertAttention(ctx, unassigned);
      clock.advance(1000);
      await upsertAttention(ctx, nextTest);
      clock.advance(1000);
      await upsertAttention(ctx, priceMismatch);
      clock.advance(1000);
      await upsertAttention(ctx, { ...unassigned, kind: 'info', code: 'note', dedupeKey: 'note', title: 'Note' });

      const queue = await listAttention(ctx);
      expect(queue.map((a) => a.kind)).toEqual(['held', 'review', 'done', 'info']);
      expect(queue[0]).toMatchObject({
        title: 'Price mismatch',
        actionLabel: 'Review evidence',
        productId: 'prod_1',
        status: 'open',
      });
      expect(await countOpenAttention(ctx)).toEqual({ held: 1, review: 1, done: 1, info: 1 });
      expect(await listAttention(ctx, { kind: 'review' })).toHaveLength(1);
      expect(await listAttention(ctx, { campaignId: 'cmp_1' })).toHaveLength(1);
      expect(await listAttention(ctx, { productId: 'prod_1' })).toHaveLength(1);
      expect(await listAttention(ctx, { limit: 2 })).toHaveLength(2);
      const other = await setup();
      expect(await listAttention(other.ctx)).toEqual([]);
    });

    it('keeps one item per dedupe key and replaces its text', async () => {
      const { ctx, clock } = await setup();
      const first = await upsertAttention(ctx, priceMismatch);
      clock.advance(60_000);
      const second = await upsertAttention(ctx, {
        ...priceMismatch,
        body: 'The approved planner is $12. Checkout now says $14.',
      });
      expect(second.id).toBe(first.id);
      expect(second.body).toBe('The approved planner is $12. Checkout now says $14.');
      expect(second.createdAt.toISOString()).toBe(first.createdAt.toISOString());
      expect(second.updatedAt.getTime() - first.updatedAt.getTime()).toBe(60_000);

      const racing = await Promise.all(Array.from({ length: 5 }, () => upsertAttention(ctx, nextTest)));
      expect(new Set(racing.map((a) => a.id)).size).toBe(1);
      expect(await listAttention(ctx)).toHaveLength(2);
    });

    it('resolves, reopens and respects a dismissal', async () => {
      const { ctx } = await setup();
      await upsertAttention(ctx, priceMismatch);
      const resolved = await resolveAttention(ctx, priceMismatch.dedupeKey);
      expect(resolved).toMatchObject({ status: 'resolved', resolvedBy: ctx.actor.id });
      expect(resolved!.resolvedAt?.toISOString()).toBe('2026-12-10T18:00:00.000Z');
      expect(await resolveAttention(ctx, priceMismatch.dedupeKey)).toBeNull();
      expect(await resolveAttention(ctx, 'unknown-key')).toBeNull();
      expect(await listAttention(ctx)).toEqual([]);
      expect(await listAttention(ctx, { status: 'resolved' })).toHaveLength(1);

      // The condition came back: the item reopens.
      const reopened = await upsertAttention(ctx, priceMismatch);
      expect(reopened).toMatchObject({ id: resolved!.id, status: 'open', resolvedAt: null, resolvedBy: null });

      // The owner dismisses a note; the same note raised again stays dismissed …
      const note = await upsertAttention(ctx, unassigned);
      await expect(resolveAttentionById(asRole(ctx, 'viewer'), note.id)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await resolveAttentionById(ctx, note.id)).toMatchObject({ status: 'dismissed' });
      expect(await upsertAttention(ctx, unassigned)).toMatchObject({ id: note.id, status: 'dismissed' });
      expect((await listAttention(ctx)).map((a) => a.code)).toEqual(['price_mismatch']);
      // … until it has something new to say.
      expect(await upsertAttention(ctx, { ...unassigned, title: 'Three orders left unassigned' })).toMatchObject({
        id: note.id,
        status: 'open',
        resolvedAt: null,
      });

      // A stop always comes back, even when dismissed with unchanged text.
      await resolveAttention(ctx, priceMismatch.dedupeKey, 'dismissed');
      expect(await upsertAttention(ctx, priceMismatch)).toMatchObject({ status: 'open' });
      expect(await listAttention(ctx, { status: 'all' })).toHaveLength(2);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
