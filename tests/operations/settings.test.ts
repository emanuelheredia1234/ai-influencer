import { afterEach, describe, expect, it } from 'vitest';
import { withSystem } from '@/db/client';
import { connectedAccounts } from '@/db/schema';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { checkAutomation, consumeAutomation, getSettings } from '@/server/core';
import { connectionsOverview, grantScope, listScopes, PERMISSION_TIERS, removeWorkspaceKey, revokeScope, saveSettingsForm, saveWorkspaceKey } from '@/server/operations';
import { useTestDb } from '../helpers/db';
import { asRole, createTestWorkspace, fixedClock } from '../helpers/factories';

const VALID_FORM = {
  currency: 'usd',
  timezone: 'America/Denver',
  consentMode: 'opt_out',
  attributionWindowDays: '7',
  assumedFee: '0.65',
  assumedClipCost: '2.50',
  noAds: 'on',
  downloadLinkTtlMinutes: '60',
  clicksDays: '400',
  eventsDays: '400',
  sessionsDays: '400',
  customerEmailDays: '730',
  paymentPayloadDays: '400',
  adLabelTemplate: 'Ad for {product}',
  aiPresenterLabel: 'AI presenter',
  allowedImportHosts: 'example.com, shop.example.com',
};

async function addSocialAccount(workspaceId: string, label = 'TikTok @mondaymap'): Promise<string> {
  const id = newId('connectedAccount');
  await withSystem((tx) =>
    tx.insert(connectedAccounts).values({ id, workspaceId, provider: 'upload_post', kind: 'social_account', label, externalRef: 'mm', platform: 'tiktok', handle: '@mondaymap', status: 'connected' }),
  );
  return id;
}

describe('operations: settings, permissions and connections (W2, I3)', () => {
  useTestDb({ postgres: true });
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('validates the settings form and stores it through core settings', async () => {
    const { ctx } = await createTestWorkspace();
    const saved = await saveSettingsForm(ctx, { ...VALID_FORM, assumedFee: '0.70', eventsDays: '90' });
    expect(saved).toMatchObject({ currency: 'USD', assumedFeeMinorPerOrder: 70, assumedClipCostMinor: 250, noAds: true, allowedImportHosts: ['example.com', 'shop.example.com'] });
    expect(saved.retention.eventsDays).toBe(90);
    expect((await getSettings(ctx)).retention.eventsDays).toBe(90);

    const fail = async (patch: Record<string, unknown>) => {
      const error = await saveSettingsForm(ctx, { ...VALID_FORM, ...patch }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      return (error as ValidationError).detail?.fieldErrors as Record<string, string[]>;
    };
    expect(Object.keys(await fail({ currency: 'dollars' }))).toEqual(['currency']);
    expect(Object.keys(await fail({ adLabelTemplate: 'Sponsored' }))).toEqual(['adLabelTemplate']);
    expect(Object.keys(await fail({ clicksDays: '0' }))).toEqual(['clicksDays']);
    expect(Object.keys(await fail({ assumedFee: 'a lot' }))).toEqual(['assumedFee']);
    expect(Object.keys(await fail({ timezone: 'Mars/Olympus' }))).toEqual(['timezone']);
    expect(Object.keys(await fail({ allowedImportHosts: 'not a host!' }))).toEqual(['allowedImportHosts']);
    // Unchecked "no ads" means ads are allowed.
    expect((await saveSettingsForm(ctx, { ...VALID_FORM, noAds: undefined })).noAds).toBe(false);
    await expect(saveSettingsForm(asRole(ctx, 'editor'), VALID_FORM)).rejects.toThrow(ForbiddenError);
  });

  it('describes the four permission tiers', () => {
    expect(PERMISSION_TIERS.map((t) => t.key)).toEqual(['private', 'approval', 'scope', 'stop']);
    expect(PERMISSION_TIERS[1]!.items.map((i) => i.code)).toContain('price.change');
    expect(PERMISSION_TIERS[3]!.items.map((i) => i.label)).toEqual(['Identity or rights disputes', 'Unexplained spending', 'Conflicting prices', 'Repeated failures']);
  });

  it('grants a scope on a named account with window, cost and count limits, enforced at execution', async () => {
    // Tuesday 2026-12-15 10:00 in Denver.
    const clock = fixedClock('2026-12-15T17:00:00.000Z');
    const { ctx } = await createTestWorkspace({ now: clock.now });
    const accountId = await addSocialAccount(ctx.workspaceId);
    const form = { action: 'publication.publish' as const, connectedAccountId: accountId, days: ['1', '2', '3', '4', '5'], startHour: '8', endHour: '20', maxCostMinor: 0, maxActions: '2', validDays: '14' };

    await expect(grantScope(asRole(ctx, 'editor'), form)).rejects.toThrow(ForbiddenError);
    await expect(grantScope(ctx, { ...form, connectedAccountId: '' })).rejects.toThrow('Name the account this scope covers.');
    await expect(grantScope(ctx, { ...form, connectedAccountId: 'acct_notmine0000000000' })).rejects.toThrow(ValidationError);
    await expect(grantScope(ctx, { ...form, action: 'price.change' as 'publication.publish' })).rejects.toThrow(ValidationError);
    await expect(grantScope(ctx, { ...form, startHour: '9', endHour: '9' })).rejects.toThrow('Start and end hour must differ.');

    const scope = await grantScope(ctx, form);
    const check = (costMinor = 0) => checkAutomation(ctx, { action: 'publication.publish', connectedAccountId: accountId, costMinor });
    expect(await check()).toMatchObject({ allowed: true, scopeId: scope.id });
    expect(await check(1)).toMatchObject({ allowed: false, code: 'cost_exceeded' });
    await consumeAutomation(ctx, scope.id, { costMinor: 0 });
    await consumeAutomation(ctx, scope.id, { costMinor: 0 });
    expect(await check()).toMatchObject({ allowed: false, code: 'actions_used' });

    // Saturday is outside the window.
    const second = await grantScope(ctx, { ...form, maxActions: '5' });
    clock.set('2026-12-19T17:00:00.000Z');
    expect(await check()).toMatchObject({ allowed: false, code: 'outside_window' });

    const { scopes } = await listScopes(ctx);
    expect(scopes.find((s) => s.id === scope.id)).toMatchObject({ state: 'used_up', accountLabel: 'TikTok @mondaymap', windowText: 'Mon, Tue, Wed, Thu, Fri, 08:00–20:00' });
    await revokeScope(ctx, second.id);
    clock.set('2026-12-16T17:00:00.000Z');
    expect(await check()).toMatchObject({ allowed: false });
    expect((await listScopes(ctx)).scopes.find((s) => s.id === second.id)!.state).toBe('revoked');
    // Past its end date the scope reads as expired.
    clock.set('2027-01-15T17:00:00.000Z');
    expect((await listScopes(ctx)).scopes.find((s) => s.id === scope.id)!.state).toBe('expired');
  });

  it('lists connections still using test credentials (I3) and never returns a secret', async () => {
    const { ctx } = await createTestWorkspace();
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.UPLOAD_POST_API_KEY;
    delete process.env.RESEND_API_KEY;
    const secret = 'sk_test_51ThisIsAVerySecretValue9876';
    const upload = 'up_live_key_never_show_me_123456';
    await saveWorkspaceKey(ctx, 'stripe', secret);
    await saveWorkspaceKey(ctx, 'upload_post', upload);
    await expect(saveWorkspaceKey(asRole(ctx, 'editor'), 'stripe', secret)).rejects.toThrow(ForbiddenError);
    await expect(saveWorkspaceKey(ctx, 'not_a_provider', secret)).rejects.toThrow();

    const overview = await connectionsOverview(ctx);
    const json = JSON.stringify(overview);
    expect(json).not.toContain(secret);
    expect(json).not.toContain(upload);
    expect(json).not.toContain('ThisIsAVerySecret');

    const payments = overview.rows.find((r) => r.key === 'payments')!;
    expect(payments).toMatchObject({ label: 'Stripe', mode: 'test', source: 'workspace' });
    expect(payments.masked).toBeTruthy();
    const keys = overview.rows.map((r) => r.key);
    expect(keys).toEqual(expect.arrayContaining(['llm', 'video', 'payments', 'publishing', 'email', 'database', 'security', 'storage', 'app_secret']));
    // Test keys and simulators are listed, with what to do next.
    const listed = overview.stillOnTest.map((r) => r.role);
    expect(listed).toEqual(expect.arrayContaining(['Payments', 'Publishing', 'Model', 'Email']));
    expect(overview.stillOnTest.find((r) => r.role === 'Payments')!.why).toMatch(/test|webhook/i);
    expect(overview.credentials.find((c) => c.provider === 'stripe')!.summary).toMatchObject({ configured: true, source: 'workspace' });

    // Viewers see the status, not the key forms.
    const viewer = await connectionsOverview(asRole(ctx, 'viewer'));
    expect(viewer.credentials).toEqual([]);

    expect(await removeWorkspaceKey(ctx, 'stripe')).toBe(true);
    expect((await connectionsOverview(ctx)).rows.find((r) => r.key === 'payments')!.mode).toBe('simulated');
  });

  it('the sample workspace refuses keys and reports simulators', async () => {
    const { ctx } = await createTestWorkspace({ isDemo: true });
    await expect(saveWorkspaceKey(ctx, 'stripe', 'sk_test_51ThisIsAVerySecretValue9876')).rejects.toThrow(/sample workspace/);
    const overview = await connectionsOverview(ctx);
    expect(overview.isDemo).toBe(true);
    for (const key of ['llm', 'payments', 'publishing', 'email'] as const) expect(overview.rows.find((r) => r.key === key)!.mode).toBe('simulated');
  });
});
