import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKSPACE_SETTINGS } from '@/db/types';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { listActivity } from '@/server/core/activity';
import { systemCtx } from '@/server/core/context';
import { getSettings, updateSettings } from '@/server/core/settings';
import { hasRealPostgres, useTestDb } from '../helpers/db';
import { asPublic, asRole, createTestWorkspace } from '../helpers/factories';

function suite(label: string, postgres: boolean) {
  describe(`settings (${label})`, () => {
    useTestDb({ postgres });

    it('starts from the pilot defaults: $99 limit, $30 tools, 7-day last click, no ads', async () => {
      const { ctx } = await createTestWorkspace();
      const settings = await getSettings(asRole(ctx, 'viewer'));
      expect(settings).toEqual(DEFAULT_WORKSPACE_SETTINGS);
      expect(settings).toMatchObject({
        monthlyCapMinor: 9900,
        sharedToolsMinorPerMonth: 3000,
        assumedClipCostMinor: 250,
        assumedFeeMinorPerOrder: 65,
        attributionWindowDays: 7,
        attributionRuleVersion: 'last-click-7d.v1',
        noAds: true,
      });
      await expect(getSettings(asPublic(ctx))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('lets the owner change settings, key by key, and records what changed', async () => {
      const { ctx, workspace } = await createTestWorkspace();
      await expect(updateSettings(asRole(ctx, 'editor'), { timezone: 'Europe/London' })).rejects.toBeInstanceOf(ForbiddenError);

      const updated = await updateSettings(ctx, {
        currency: 'eur',
        timezone: 'Europe/London',
        monthlyCapMinor: 15000,
        retention: { clicksDays: 90 },
        disclosure: { aiPresenterLabel: 'AI host' },
        allowedImportHosts: ['Seller.Example.test'],
      });
      expect(updated).toMatchObject({
        currency: 'EUR',
        timezone: 'Europe/London',
        monthlyCapMinor: 15000,
        // Untouched keys keep their values, also inside nested groups.
        sharedToolsMinorPerMonth: 3000,
        consentMode: 'opt_out',
        retention: { ...DEFAULT_WORKSPACE_SETTINGS.retention, clicksDays: 90 },
        disclosure: { adLabelTemplate: 'Ad for {product}', aiPresenterLabel: 'AI host' },
        allowedImportHosts: ['seller.example.test'],
      });
      expect(await getSettings(ctx)).toEqual(updated);
      // A context built afterwards sees the new values; the old one is a snapshot.
      expect((await systemCtx(workspace.id)).workspace.settings.timezone).toBe('Europe/London');
      expect(ctx.workspace.settings.timezone).toBe('America/Denver');

      const [entry] = await listActivity(ctx);
      expect(entry).toMatchObject({ action: 'settings.updated', subjectType: 'workspace' });
      expect(Object.keys(entry!.detail.changed as object).sort()).toEqual(
        ['allowedImportHosts', 'currency', 'disclosure', 'monthlyCapMinor', 'retention', 'timezone'].sort(),
      );
      expect((entry!.detail.changed as Record<string, unknown>).monthlyCapMinor).toEqual({ from: 9900, to: 15000 });

      // Saving the same values again changes and logs nothing.
      expect(await updateSettings(ctx, { timezone: 'Europe/London', noAds: undefined })).toEqual(updated);
      expect(await listActivity(ctx)).toHaveLength(1);
    });

    it('refuses values that would break money, time or disclosure rules', async () => {
      const { ctx } = await createTestWorkspace();
      const bad: Parameters<typeof updateSettings>[1][] = [
        { currency: 'dollars' },
        { timezone: 'Mars/Olympus' },
        { monthlyCapMinor: -1 },
        { monthlyCapMinor: 99.5 },
        { attributionWindowDays: 0 },
        { consentMode: 'whatever' as never },
        { retention: { clicksDays: 0 } },
        { allowedImportHosts: ['http://example.test/path'] },
        { allowedImportHosts: ['localhost'] },
        // The cap must cover the fixed tools.
        { monthlyCapMinor: 2000 },
        { sharedToolsMinorPerMonth: 20000 },
        // Every ad label names the product.
        { disclosure: { adLabelTemplate: 'Sponsored' } },
        { unknownKey: true } as never,
      ];
      for (const patch of bad) await expect(updateSettings(ctx, patch)).rejects.toBeInstanceOf(ValidationError);
      expect(await getSettings(ctx)).toEqual(DEFAULT_WORKSPACE_SETTINGS);
      expect(await listActivity(ctx)).toEqual([]);
    });

    it('does not lose a concurrent change to another key', async () => {
      const { ctx } = await createTestWorkspace();
      await Promise.all([
        updateSettings(ctx, { timezone: 'Europe/Paris' }),
        updateSettings(ctx, { attributionWindowDays: 14 }),
        updateSettings(ctx, { retention: { eventsDays: 30 } }),
        updateSettings(ctx, { downloadLinkTtlMinutes: 120 }),
      ]);
      expect(await getSettings(ctx)).toMatchObject({
        timezone: 'Europe/Paris',
        attributionWindowDays: 14,
        downloadLinkTtlMinutes: 120,
        retention: { ...DEFAULT_WORKSPACE_SETTINGS.retention, eventsDays: 30 },
      });
    });
  });
}

suite('embedded', false);
if (hasRealPostgres) suite('postgres', true);
