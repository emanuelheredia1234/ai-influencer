import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { connectedAccounts } from '@/db/schema';
import { BlockedError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { DAY, HOUR } from '@/lib/time';
import { listActivity } from '@/server/core/activity';
import { listAttention } from '@/server/core/attention';
import type { Ctx } from '@/server/core/context';
import { activeHolds } from '@/server/core/holds';
import { enqueueJob, getJob } from '@/server/core/jobs';
import {
  OWNER_APPROVAL_ACTIONS,
  assertNotPaused,
  checkAutomation,
  clearStop,
  consumeAutomation,
  getPauseState,
  grantAutomationScope,
  listAutomationScopes,
  pauseWorkspace,
  raiseStop,
  requiresOwnerApproval,
  resumeWorkspace,
  revokeAutomationScope,
} from '@/server/core/policy';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';
import { createTestCampaign, createTestProduct } from '../helpers/records';

/** Thursday 10 December 2026, 11:00 in America/Denver (the default workspace timezone). */
const THURSDAY_11AM = '2026-12-10T18:00:00.000Z';

async function setup() {
  const clock = fixedClock(THURSDAY_11AM);
  const ws = await createTestWorkspace({ now: clock.now });
  return { ...ws, clock };
}

async function connectAccount(
  ctx: Ctx,
  status: (typeof connectedAccounts.$inferInsert)['status'] = 'connected',
): Promise<string> {
  const id = newId('connectedAccount');
  await ctx.db((tx) =>
    tx.insert(connectedAccounts).values({
      id,
      workspaceId: ctx.workspaceId,
      provider: 'upload_post',
      kind: 'social_account',
      label: 'Monday Map TikTok',
      externalRef: id,
      platform: 'tiktok',
      status,
    }),
  );
  return id;
}

const weekdays = { days: [1, 2, 3, 4, 5], startHour: 8, endHour: 20 };

function suite(label: string, postgres: boolean) {
  describe(`policy (${label})`, () => {
    useTestDb({ postgres });

    it('knows which actions wait for the owner', () => {
      // New products, voices, claims, account connections, prices, spend increases and first
      // public releases (REQUIREMENTS W2.2).
      expect([...OWNER_APPROVAL_ACTIONS].sort()).toEqual(
        [
          'account.connect',
          'claim.approve',
          'presenter.likeness',
          'presenter.voice',
          'price.change',
          'product.create',
          'publication.first_release',
          'spend.increase',
        ].sort(),
      );
      for (const action of OWNER_APPROVAL_ACTIONS) expect(requiresOwnerApproval(action)).toBe(true);
      for (const action of ['research.run', 'script.draft', 'receipt.reconcile', 'preview.create'] as const) {
        expect(requiresOwnerApproval(action)).toBe(false);
      }
      // Automatable actions need the owner unless a scope covers the run; unknown ones always do.
      expect(requiresOwnerApproval('publication.publish')).toBe(true);
      expect(requiresOwnerApproval('something.new')).toBe(true);
    });

    it('pauses marketing work and leaves essential work running', async () => {
      const { ctx } = await setup();
      const marketing = await enqueueJob(ctx, { type: 'render.run', taskKey: 'render:1' });
      const essential = await enqueueJob(ctx, { type: 'order.reconcile', taskKey: 'order:1' });

      await expect(pauseWorkspace(asRole(ctx, 'editor'), 'no')).rejects.toBeInstanceOf(ForbiddenError);
      await expect(assertNotPaused(ctx, 'marketing')).resolves.toBeUndefined();

      const paused = await pauseWorkspace(ctx, 'Rights dispute about the voice');
      expect(paused).toMatchObject({ changed: true, cancelled: 1, cancelRequested: 0 });
      expect(paused.pausedAt.toISOString()).toBe(THURSDAY_11AM);
      expect(await getPauseState(ctx)).toMatchObject({ reason: 'Rights dispute about the voice', pausedBy: ctx.actor.id });

      // The context was built before the pause; the gate reads the current state.
      expect(ctx.workspace.pausedAt).toBeNull();
      await expect(assertNotPaused(ctx, 'marketing')).rejects.toMatchObject({ code: 'paused' });
      await expect(assertNotPaused(ctx, 'marketing')).rejects.toBeInstanceOf(BlockedError);
      await expect(assertNotPaused(ctx, 'essential')).resolves.toBeUndefined();

      expect((await getJob(ctx, marketing.job.id))?.status).toBe('cancelled');
      expect((await getJob(ctx, essential.job.id))?.status).toBe('queued');

      const queue = await listAttention(ctx);
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({ kind: 'info', code: 'workspace_paused' });
      expect(queue[0]!.body).toContain('Payments, deliveries and refunds keep working');
      expect((await listActivity(ctx)).map((a) => a.action)).toEqual(['workspace.paused', 'job.marketing_cancelled']);

      // Pausing again changes nothing.
      const again = await pauseWorkspace(ctx, 'Another reason');
      expect(again).toMatchObject({ changed: false, cancelled: 0 });
      expect(again.pausedAt.toISOString()).toBe(THURSDAY_11AM);
      expect((await getPauseState(ctx)).reason).toBe('Rights dispute about the voice');

      await expect(resumeWorkspace(asRole(ctx, 'editor'))).rejects.toBeInstanceOf(ForbiddenError);
      expect(await resumeWorkspace(ctx)).toEqual({ changed: true });
      expect(await resumeWorkspace(ctx)).toEqual({ changed: false });
      expect((await getPauseState(ctx)).pausedAt).toBeNull();
      await expect(assertNotPaused(ctx, 'marketing')).resolves.toBeUndefined();
      expect(await listAttention(ctx)).toHaveLength(0);
      // Cancelled work stays cancelled; it is started again deliberately.
      expect((await getJob(ctx, marketing.job.id))?.status).toBe('cancelled');
    });

    it('pausing one workspace does not pause another', async () => {
      const a = await setup();
      const b = await setup();
      const theirs = await enqueueJob(b.ctx, { type: 'render.run', taskKey: 'render:1' });
      await pauseWorkspace(a.ctx, 'Paused');
      await expect(assertNotPaused(b.ctx, 'marketing')).resolves.toBeUndefined();
      expect((await getJob(b.ctx, theirs.job.id))?.status).toBe('queued');
    });

    it('allows an automated action only inside its scope', async () => {
      const { ctx, clock } = await setup();
      const accountId = await connectAccount(ctx);
      const otherAccountId = await connectAccount(ctx);
      const check = (extra: Partial<Parameters<typeof checkAutomation>[1]> = {}) =>
        checkAutomation(ctx, { action: 'publication.publish', connectedAccountId: accountId, costMinor: 0, ...extra });

      expect(await check()).toMatchObject({ allowed: false, code: 'no_scope' });

      await expect(
        grantAutomationScope(asRole(ctx, 'editor'), {
          action: 'publication.publish',
          connectedAccountId: accountId,
          timeWindow: weekdays,
          maxActions: 2,
          maxCostMinor: 500,
          validFrom: clock.now(),
          validUntil: new Date(clock.now().getTime() + 14 * DAY),
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      const scope = await grantAutomationScope(ctx, {
        action: 'publication.publish',
        connectedAccountId: accountId,
        timeWindow: weekdays,
        maxActions: 2,
        maxCostMinor: 500,
        validFrom: new Date(clock.now().getTime() + HOUR),
        validUntil: new Date(clock.now().getTime() + 14 * DAY),
      });
      expect(await listAutomationScopes(ctx)).toHaveLength(1);

      // Validity window.
      expect(await check()).toMatchObject({ allowed: false, code: 'not_yet_valid', scopeId: scope.id });
      clock.advance(HOUR);
      expect(await check()).toMatchObject({ allowed: true, code: 'ok', scopeId: scope.id });

      // Named account and named action only.
      expect(await check({ connectedAccountId: otherAccountId })).toMatchObject({ allowed: false, code: 'no_scope' });
      expect(await check({ connectedAccountId: null })).toMatchObject({ allowed: false, code: 'no_scope' });
      expect(await check({ action: 'publication.schedule' })).toMatchObject({ allowed: false, code: 'no_scope' });
      expect(await check({ action: 'publication.first_release' })).toMatchObject({ allowed: false, code: 'owner_only' });

      // Maximum cost.
      expect(await check({ costMinor: 500 })).toMatchObject({ allowed: true });
      expect(await check({ costMinor: 501 })).toMatchObject({ allowed: false, code: 'cost_exceeded' });
      await expect(check({ costMinor: 1.5 })).rejects.toBeInstanceOf(ValidationError);

      // Local time window in the workspace timezone: Thursday 21:00 and Saturday noon are out.
      clock.set('2026-12-11T04:00:00.000Z');
      expect(await check()).toMatchObject({ allowed: false, code: 'outside_window' });
      clock.set('2026-12-11T03:59:00.000Z'); // Thursday 20:59 — the window ends at 20:00
      expect(await check()).toMatchObject({ allowed: false, code: 'outside_window' });
      clock.set('2026-12-11T02:59:00.000Z'); // Thursday 19:59
      expect(await check()).toMatchObject({ allowed: true });
      clock.set('2026-12-12T19:00:00.000Z'); // Saturday noon
      expect(await check()).toMatchObject({ allowed: false, code: 'outside_window' });
      clock.set('2026-12-14T15:00:00.000Z'); // Monday 08:00
      expect(await check()).toMatchObject({ allowed: true });

      // The scope ends fourteen days after it was granted, to the millisecond.
      clock.set('2026-12-24T17:59:59.999Z');
      expect(await check()).toMatchObject({ allowed: true });
      clock.set('2026-12-24T18:00:00.000Z');
      expect(await check()).toMatchObject({ allowed: false, code: 'expired' });
    });

    it('counts actions and cost against the scope, atomically', async () => {
      const { ctx, clock } = await setup();
      const accountId = await connectAccount(ctx);
      const scope = await grantAutomationScope(ctx, {
        action: 'publication.publish',
        connectedAccountId: accountId,
        timeWindow: weekdays,
        maxActions: 3,
        maxCostMinor: 400,
        validFrom: clock.now(),
        validUntil: new Date(clock.now().getTime() + DAY),
      });
      const check = (costMinor = 0) =>
        checkAutomation(ctx, { action: 'publication.publish', connectedAccountId: accountId, costMinor });

      const used = await consumeAutomation(ctx, scope.id, { costMinor: 300 });
      expect(used).toMatchObject({ usedActions: 1, usedCostMinor: 300 });
      expect(await check(100)).toMatchObject({ allowed: true });
      expect(await check(101)).toMatchObject({ allowed: false, code: 'cost_exceeded' });
      await expect(consumeAutomation(ctx, scope.id, { costMinor: 101 })).rejects.toMatchObject({ code: 'automation_limit' });

      // Two runs race for the two actions that are left, plus one too many.
      const racing = await Promise.allSettled([
        consumeAutomation(ctx, scope.id, { costMinor: 0 }),
        consumeAutomation(ctx, scope.id, { costMinor: 0 }),
        consumeAutomation(ctx, scope.id, { costMinor: 0 }),
      ]);
      expect(racing.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      expect(racing.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect((await listAutomationScopes(ctx))[0]).toMatchObject({ usedActions: 3, usedCostMinor: 300 });
      expect(await check()).toMatchObject({ allowed: false, code: 'actions_used' });

      // Outside the scope's dates nothing can be consumed either.
      const short = await grantAutomationScope(ctx, {
        action: 'publication.schedule',
        connectedAccountId: accountId,
        timeWindow: weekdays,
        maxActions: 5,
        maxCostMinor: 0,
        validFrom: clock.now(),
        validUntil: new Date(clock.now().getTime() + HOUR),
      });
      clock.advance(HOUR);
      await expect(consumeAutomation(ctx, short.id, { costMinor: 0 })).rejects.toBeInstanceOf(BlockedError);
    });

    it('stops on revoked permission', async () => {
      const { ctx, clock } = await setup();
      const accountId = await connectAccount(ctx);
      const scope = await grantAutomationScope(ctx, {
        action: 'publication.publish',
        connectedAccountId: accountId,
        timeWindow: { days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 },
        maxActions: 10,
        maxCostMinor: 0,
        validFrom: clock.now(),
        validUntil: new Date(clock.now().getTime() + 30 * DAY),
      });
      const check = () => checkAutomation(ctx, { action: 'publication.publish', connectedAccountId: accountId, costMinor: 0 });
      expect(await check()).toMatchObject({ allowed: true });

      // The platform permission is checked at execution time, every time.
      for (const status of ['revoked', 'needs_reauth', 'error', 'pending'] as const) {
        await ctx.db((tx) => tx.update(connectedAccounts).set({ status }).where(eq(connectedAccounts.id, accountId)));
        expect(await check()).toMatchObject({ allowed: false, code: 'account_not_connected' });
      }
      await ctx.db((tx) =>
        tx
          .update(connectedAccounts)
          .set({ status: 'connected', expiresAt: clock.now() })
          .where(eq(connectedAccounts.id, accountId)),
      );
      expect(await check()).toMatchObject({ allowed: false, code: 'account_not_connected' });
      await ctx.db((tx) => tx.update(connectedAccounts).set({ expiresAt: null }).where(eq(connectedAccounts.id, accountId)));
      expect(await check()).toMatchObject({ allowed: true });

      // A pause stops automation too.
      await pauseWorkspace(ctx, 'Paused');
      expect(await check()).toMatchObject({ allowed: false, code: 'paused' });
      await resumeWorkspace(ctx);

      // The owner withdraws the scope.
      await expect(revokeAutomationScope(asRole(ctx, 'editor'), scope.id)).rejects.toBeInstanceOf(ForbiddenError);
      expect(await revokeAutomationScope(ctx, scope.id)).toMatchObject({ status: 'revoked' });
      expect((await revokeAutomationScope(ctx, scope.id)).status).toBe('revoked');
      expect(await check()).toMatchObject({ allowed: false, code: 'no_scope' });
      await expect(consumeAutomation(ctx, scope.id, { costMinor: 0 })).rejects.toBeInstanceOf(BlockedError);
      await expect(revokeAutomationScope(ctx, 'scope_missing')).rejects.toBeInstanceOf(NotFoundError);
    });

    it('validates automation scopes', async () => {
      const { ctx, clock } = await setup();
      const base = {
        action: 'render.create',
        timeWindow: weekdays,
        maxActions: 1,
        maxCostMinor: 250,
        validFrom: clock.now(),
        validUntil: new Date(clock.now().getTime() + DAY),
      };
      await expect(grantAutomationScope(ctx, { ...base, action: 'price.change' })).rejects.toBeInstanceOf(ValidationError);
      await expect(
        grantAutomationScope(ctx, { ...base, timeWindow: { days: [], startHour: 8, endHour: 20 } }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        grantAutomationScope(ctx, { ...base, timeWindow: { days: [7], startHour: 8, endHour: 20 } }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        grantAutomationScope(ctx, { ...base, timeWindow: { days: [1], startHour: 8, endHour: 8 } }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(grantAutomationScope(ctx, { ...base, maxActions: -1 })).rejects.toBeInstanceOf(ValidationError);
      await expect(grantAutomationScope(ctx, { ...base, validUntil: clock.now() })).rejects.toBeInstanceOf(ValidationError);
      await expect(grantAutomationScope(ctx, { ...base, connectedAccountId: 'acct_missing' })).rejects.toBeInstanceOf(
        NotFoundError,
      );

      // A scope without an account covers an action that involves none, e.g. a render.
      const scope = await grantAutomationScope(ctx, base);
      expect(await checkAutomation(ctx, { action: 'render.create', costMinor: 250 })).toMatchObject({
        allowed: true,
        scopeId: scope.id,
      });
      // A window that runs past midnight.
      const night = await grantAutomationScope(ctx, {
        ...base,
        action: 'publication.schedule',
        timeWindow: { days: [4], startHour: 22, endHour: 6 },
      });
      clock.set('2026-12-11T05:30:00.000Z'); // Thursday 22:30
      expect(await checkAutomation(ctx, { action: 'publication.schedule', costMinor: 0 })).toMatchObject({
        allowed: true,
        scopeId: night.id,
      });
      clock.set('2026-12-10T19:00:00.000Z'); // Thursday noon
      expect(await checkAutomation(ctx, { action: 'publication.schedule', costMinor: 0 })).toMatchObject({
        allowed: false,
        code: 'outside_window',
      });
    });

    it('always stops: hold, queue item and trail entry', async () => {
      const { ctx } = await setup();
      const campaignId = await createTestCampaign(ctx, await createTestProduct(ctx));
      const stop = {
        code: 'rights_dispute',
        title: 'Rights dispute over the voice',
        body: 'The licensor says the voice license does not cover ads. Nothing ships until this is settled.',
        subject: { type: 'campaign', id: campaignId },
        campaignId,
        actionLabel: 'Review rights',
        actionHref: '/app/products',
      };
      const raised = await raiseStop(ctx, stop);
      expect(raised.hold).toMatchObject({
        subjectType: 'campaign',
        subjectId: campaignId,
        reasonCode: 'rights_dispute',
        status: 'active',
      });
      expect(raised.attention).toMatchObject({
        kind: 'held',
        code: 'rights_dispute',
        campaignId,
        actionLabel: 'Review rights',
        status: 'open',
      });
      expect(await activeHolds(ctx, 'campaign', campaignId)).toHaveLength(1);

      // Raising it again changes nothing.
      const again = await raiseStop(ctx, stop);
      expect(again.hold?.id).toBe(raised.hold?.id);
      expect(again.attention.id).toBe(raised.attention.id);
      expect(await listAttention(ctx)).toHaveLength(1);
      const actions = (await listActivity(ctx)).map((a) => a.action);
      expect(actions.filter((a) => a === 'stop.raised')).toHaveLength(1);
      expect(actions.filter((a) => a === 'hold.placed')).toHaveLength(1);

      // A stop without a subject is a queue item and a trail entry.
      const general = await raiseStop(ctx, {
        code: 'unexplained_spend',
        title: 'Unexplained spend',
        body: 'A bill arrived that matches no job.',
      });
      expect(general.hold).toBeNull();
      expect(await listAttention(ctx)).toHaveLength(2);

      await expect(clearStop(asRole(ctx, 'editor'), stop, 'no')).rejects.toBeInstanceOf(ForbiddenError);
      await clearStop(ctx, stop, 'License extended in writing.');
      expect(await activeHolds(ctx, 'campaign', campaignId)).toHaveLength(0);
      expect((await listAttention(ctx)).map((a) => a.code)).toEqual(['unexplained_spend']);
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
