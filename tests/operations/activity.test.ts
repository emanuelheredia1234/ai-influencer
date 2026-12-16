import { describe, expect, it } from 'vitest';
import { logActivity, type Ctx } from '@/server/core';
import { activityPage, parseActivityFilters } from '@/server/operations';
import { ForbiddenError } from '@/lib/errors';
import { accessLogPage } from '@/server/operations';
import { useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

async function seed(ctx: Ctx, clock: { advance: (ms: number) => void }) {
  const entries: [string, Parameters<typeof logActivity>[1]][] = [
    ['a', { workflow: 'creative', action: 'campaign.created', summary: 'Created campaign C1.', campaignId: 'cmp_one', productId: 'prod_one' }],
    ['b', { workflow: 'commerce', action: 'order.paid', summary: 'Order MM-001 paid.', orderId: 'ord_one', campaignId: 'cmp_one', productId: 'prod_one' }],
    ['c', { workflow: 'commerce', action: 'refund.recorded', summary: 'Refund of $3 recorded.', orderId: 'ord_one' }],
    ['d', { workflow: 'product_research', action: 'claim.approved', summary: 'Claim approved.', productId: 'prod_two' }],
  ];
  for (const [, input] of entries) {
    await logActivity(ctx, input);
    clock.advance(1000);
  }
}

describe('operations: activity log (R2) and access log', () => {
  useTestDb({ postgres: true });

  it('filters by workflow, campaign, product and order, newest first, with load more', async () => {
    const clock = fixedClock();
    const { ctx } = await createTestWorkspace({ now: clock.now });
    await seed(ctx, clock);
    for (let i = 0; i < 12; i++) {
      await logActivity(ctx, { workflow: 'system', action: 'settings.updated', summary: `Change ${i}` });
      clock.advance(1000);
    }

    const byOrder = await activityPage(ctx, parseActivityFilters({ order: 'ord_one' }));
    expect(byOrder.entries.map((e) => e.action)).toEqual(['refund.recorded', 'order.paid']);
    expect((await activityPage(ctx, parseActivityFilters({ workflow: 'commerce' }))).entries).toHaveLength(2);
    expect((await activityPage(ctx, parseActivityFilters({ campaign: 'cmp_one' }))).entries.map((e) => e.action)).toEqual(['order.paid', 'campaign.created']);
    expect((await activityPage(ctx, parseActivityFilters({ product: 'prod_two' }))).entries.map((e) => e.action)).toEqual(['claim.approved']);

    // Malformed values are ignored rather than trusted.
    const odd = parseActivityFilters({ workflow: 'nope', order: "ord'; drop table", limit: '5000' });
    expect(odd).toEqual({});

    // Load more: pages never overlap and end with a null cursor.
    const first = await activityPage(ctx, parseActivityFilters({ limit: '10' }));
    expect(first.entries).toHaveLength(10);
    expect(first.nextBefore).toBe(first.entries[9]!.id);
    const second = await activityPage(ctx, parseActivityFilters({ limit: '10', before: first.nextBefore! }));
    expect(second.entries).toHaveLength(6);
    expect(second.nextBefore).toBeNull();
    expect(new Set([...first.entries, ...second.entries].map((e) => e.id)).size).toBe(16);
  });

  it('never shows another workspace’s entries, even by id', async () => {
    const clock = fixedClock();
    const one = await createTestWorkspace({ name: 'One', now: clock.now });
    const two = await createTestWorkspace({ name: 'Two', now: clock.now });
    await seed(one.ctx, clock);
    await logActivity(two.ctx, { workflow: 'commerce', action: 'order.paid', summary: 'Other shop order.', orderId: 'ord_one' });

    const mine = await activityPage(one.ctx, parseActivityFilters({ order: 'ord_one' }));
    expect(mine.entries.every((e) => e.workspaceId === one.ctx.workspaceId)).toBe(true);
    expect(mine.entries.map((e) => e.summary)).not.toContain('Other shop order.');
    const theirs = await activityPage(two.ctx, parseActivityFilters({}));
    expect(theirs.entries.map((e) => e.summary)).toEqual(['Other shop order.']);
    // A cursor from another workspace matches nothing.
    const foreign = await activityPage(two.ctx, parseActivityFilters({ before: mine.entries[0]!.id }));
    expect(foreign.entries).toEqual([]);
  });

  it('shows the access log to owners only', async () => {
    const { ctx } = await createTestWorkspace();
    expect(await accessLogPage(ctx)).toEqual([]);
    await expect(accessLogPage(asRole(ctx, 'editor'))).rejects.toThrow(ForbiddenError);
  });
});
