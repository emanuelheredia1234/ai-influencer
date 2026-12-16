/**
 * Upload-Post profiles and the social accounts connected to them (REQUIREMENTS D1, D2).
 *
 * The API key is entered on Settings → Connections (providers/credentials); this module only
 * talks to the provider. Connected accounts are mirrored into `connected_accounts`
 * (kind `social_account`, `externalRef` = profile username, `meta.accountId` = the platform's
 * own stable account id). Direct publishing is a per-account capability that only a proven
 * private access test grants; it is dropped when a different account is connected under the
 * same profile and platform, or when the account disappears.
 */
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { connectedAccounts } from '@/db/schema';
import type { AccountCapabilities } from '@/db/types';
import { appUrl } from '@/lib/env';
import { NotFoundError, ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { logActivity, requireRole, type Ctx } from '@/server/core';
import { PUBLISH_PLATFORMS, describePublishingConnection, type Profile, type PublishPlatform, type ValidateResult } from '@/server/providers/publishing';
import type { ConnectionStatus } from '@/server/providers/types';
import { CHANNEL_RULES, type ChannelRule } from './channels';
import { publishingProviderFor } from './provider';
import { CHANNEL_LABEL, UPLOAD_POST, isPublishPlatform, type ConnectedAccount } from './types';

export interface AccountView {
  id: string;
  /** e.g. "YouTube Shorts @mondaymap_youtube". */
  label: string;
  platform: PublishPlatform;
  platformLabel: string;
  handle: string | null;
  displayName: string | null;
  /** Upload-Post profile username the account is connected under. */
  profile: string;
  /** The platform's own account id; stable across reconnects. */
  platformAccountId: string | null;
  status: ConnectedAccount['status'];
  needsReauth: boolean;
  /** True while the account lives in the simulator (no Upload-Post key, or a demo workspace). */
  isTest: boolean;
  directPublish: AccountCapabilities['directPublish'] | null;
  scheduling: AccountCapabilities['scheduling'] | null;
  lastTest: AccountCapabilities['lastTest'] | null;
  permittedScope: string[];
  lastCheckedAt: Date | null;
  /** TikTok posting needs a paid Upload-Post plan; null when unknown. */
  planAllowsPosting: boolean | null;
  rule: ChannelRule;
}

function metaString(meta: Record<string, unknown>, key: string): string | null {
  const v = meta[key];
  return typeof v === 'string' && v ? v : null;
}

export function toAccountView(row: ConnectedAccount): AccountView | null {
  if (!isPublishPlatform(row.platform)) return null;
  const meta = row.meta ?? {};
  const canTikTok = typeof meta.canTikTok === 'boolean' ? meta.canTikTok : null;
  return {
    id: row.id,
    label: row.label,
    platform: row.platform,
    platformLabel: CHANNEL_LABEL[row.platform],
    handle: row.handle,
    displayName: metaString(meta, 'displayName'),
    profile: row.externalRef ?? '',
    platformAccountId: metaString(meta, 'accountId'),
    status: row.status,
    needsReauth: row.status === 'needs_reauth',
    isTest: row.isTest,
    directPublish: row.capabilities?.directPublish ?? null,
    scheduling: row.capabilities?.scheduling ?? null,
    lastTest: row.capabilities?.lastTest ?? null,
    permittedScope: row.permittedScope ?? [],
    lastCheckedAt: row.lastCheckedAt,
    planAllowsPosting: row.platform === 'tiktok' ? canTikTok : true,
    rule: CHANNEL_RULES[row.platform],
  };
}

/** The social accounts of this workspace's Upload-Post profiles, by profile and platform. */
export async function listAccounts(ctx: Ctx): Promise<AccountView[]> {
  requireRole(ctx, 'viewer');
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(connectedAccounts)
      .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), eq(connectedAccounts.provider, UPLOAD_POST), eq(connectedAccounts.kind, 'social_account')))
      .orderBy(asc(connectedAccounts.externalRef), asc(connectedAccounts.platform)),
  );
  return rows.map(toAccountView).filter((v): v is AccountView => v !== null);
}

export async function getAccountRow(ctx: Ctx, accountId: string): Promise<ConnectedAccount | null> {
  const [row] = await ctx.db((tx) =>
    tx
      .select()
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.workspaceId, ctx.workspaceId),
          eq(connectedAccounts.id, accountId),
          eq(connectedAccounts.provider, UPLOAD_POST),
          eq(connectedAccounts.kind, 'social_account'),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

export async function getAccount(ctx: Ctx, accountId: string): Promise<AccountView | null> {
  requireRole(ctx, 'viewer');
  const row = await getAccountRow(ctx, accountId);
  return row ? toAccountView(row) : null;
}

export interface SyncResult {
  provider: 'upload_post' | 'simulator';
  plan: string | null;
  canTikTok: boolean | null;
  detail: string;
  profiles: { username: string; displayName: string | null; platforms: string[] }[];
  added: number;
  updated: number;
  disconnected: number;
}

/** Capabilities without the publishing proof: what is left when the account identity changed or vanished. */
function withoutProof(capabilities: AccountCapabilities): AccountCapabilities {
  const { directPublish: _d, scheduling: _s, ...rest } = capabilities;
  return rest;
}

/**
 * Read the provider's profiles and connected accounts and mirror them (D1). Network first,
 * then one transaction. A different platform account under the same profile and platform
 * drops the proven capability: the proof belonged to the old account.
 */
export async function syncAccounts(ctx: Ctx): Promise<SyncResult> {
  requireRole(ctx, 'editor');
  const provider = await publishingProviderFor(ctx);
  const validation: ValidateResult = await provider.validate();
  const profiles: Profile[] = validation.ok ? await provider.listProfiles() : [];
  const isTest = provider.id === 'simulator';
  const now = ctx.now();

  const fetched = new Map<string, { profile: Profile; account: Profile['accounts'][number] }>();
  for (const profile of profiles) {
    for (const account of profile.accounts) {
      if (!isPublishPlatform(account.platform)) continue;
      fetched.set(`${profile.username.toLowerCase()}|${account.platform}`, { profile, account });
    }
  }

  const counts = await ctx.db(async (tx) => {
    let added = 0;
    let updated = 0;
    let disconnected = 0;
    const existing = await tx
      .select()
      .from(connectedAccounts)
      .where(and(eq(connectedAccounts.workspaceId, ctx.workspaceId), eq(connectedAccounts.provider, UPLOAD_POST), eq(connectedAccounts.kind, 'social_account')))
      .for('update');
    const byKey = new Map(existing.map((r) => [`${(r.externalRef ?? '').toLowerCase()}|${r.platform}`, r]));

    if (validation.ok) {
      for (const [key, { profile, account }] of fetched) {
        const status = account.reauthRequired ? ('needs_reauth' as const) : ('connected' as const);
        const meta = {
          accountId: account.accountId,
          displayName: account.displayName,
          platformCapabilities: account.capabilities,
          plan: validation.plan ?? null,
          canTikTok: validation.canTikTok ?? null,
        };
        const label = `${CHANNEL_LABEL[account.platform as PublishPlatform]} ${account.handle ? `@${account.handle}` : account.accountId}`;
        const row = byKey.get(key);
        if (!row) {
          const [inserted] = await tx
            .insert(connectedAccounts)
            .values({
              id: newId('connectedAccount'),
              workspaceId: ctx.workspaceId,
              provider: UPLOAD_POST,
              kind: 'social_account',
              label,
              externalRef: profile.username,
              platform: account.platform,
              handle: account.handle,
              status,
              isTest,
              permittedScope: ['export'],
              capabilities: {},
              meta,
              ownerUserId: ctx.actor.id,
              lastCheckedAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning();
          if (inserted) {
            added++;
            await logActivity(ctx, {
              workflow: 'distribution',
              action: 'account.connected',
              summary: `${label} is connected under the publishing profile ${profile.username}. Direct publishing stays off until a private access test passes.`,
              subjectType: 'connected_account',
              subjectId: inserted.id,
            });
          }
          continue;
        }
        const identityChanged = metaString(row.meta ?? {}, 'accountId') !== account.accountId;
        const capabilities = identityChanged ? withoutProof(row.capabilities ?? {}) : (row.capabilities ?? {});
        await tx
          .update(connectedAccounts)
          .set({
            label,
            handle: account.handle,
            status,
            isTest,
            meta: { ...(row.meta ?? {}), ...meta },
            capabilities,
            permittedScope: identityChanged ? ['export'] : row.permittedScope,
            lastCheckedAt: now,
            updatedAt: now,
          })
          .where(eq(connectedAccounts.id, row.id));
        if (identityChanged || row.status !== status) {
          updated++;
          await logActivity(ctx, {
            workflow: 'distribution',
            action: identityChanged ? 'account.identity_changed' : `account.${status}`,
            summary: identityChanged
              ? `A different ${CHANNEL_LABEL[account.platform as PublishPlatform]} account is now connected under ${profile.username}. Direct publishing is off until it passes its own access test.`
              : status === 'needs_reauth'
                ? `${label} must be reconnected before anything is posted to it.`
                : `${label} is connected again.`,
            subjectType: 'connected_account',
            subjectId: row.id,
          });
        }
      }
      for (const row of existing) {
        const key = `${(row.externalRef ?? '').toLowerCase()}|${row.platform}`;
        if (fetched.has(key) || row.status === 'revoked') continue;
        await tx
          .update(connectedAccounts)
          .set({ status: 'revoked', capabilities: withoutProof(row.capabilities ?? {}), permittedScope: ['export'], lastCheckedAt: now, updatedAt: now })
          .where(eq(connectedAccounts.id, row.id));
        disconnected++;
        await logActivity(ctx, {
          workflow: 'distribution',
          action: 'account.disconnected',
          summary: `${row.label} is no longer connected. Direct publishing to it is off.`,
          subjectType: 'connected_account',
          subjectId: row.id,
        });
      }
    }
    await logActivity(ctx, {
      workflow: 'distribution',
      action: 'accounts.synced',
      summary: validation.ok
        ? `Publishing accounts checked${isTest ? ' (simulator)' : ''}: ${fetched.size} connected, ${added} new, ${disconnected} disconnected.`
        : `Publishing accounts could not be checked: ${validation.detail}`,
      detail: { provider: provider.id, plan: validation.plan ?? null, canTikTok: validation.canTikTok ?? null, ok: validation.ok },
    });
    return { added, updated, disconnected };
  });

  return {
    provider: provider.id,
    plan: validation.plan ?? null,
    canTikTok: validation.canTikTok ?? null,
    detail: validation.detail,
    profiles: profiles.map((p) => ({ username: p.username, displayName: p.displayName, platforms: p.accounts.map((a) => a.platform) })),
    ...counts,
  };
}

const profileNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_@-]{3,60}$/, 'Use 3 to 60 letters, digits, _, @ or -. The name cannot be changed later.');

/** The profiles the provider knows for this key (network). */
export async function listPublishingProfiles(ctx: Ctx): Promise<Profile[]> {
  requireRole(ctx, 'viewer');
  const provider = await publishingProviderFor(ctx);
  return provider.listProfiles();
}

/** Create an Upload-Post profile (the `user` of every upload), then mirror accounts. Owner only. */
export async function createPublishingProfile(ctx: Ctx, rawUsername: string): Promise<SyncResult> {
  requireRole(ctx, 'owner');
  const username = profileNameSchema.parse(rawUsername);
  const provider = await publishingProviderFor(ctx);
  await provider.createProfile(username);
  await logActivity(ctx, {
    workflow: 'distribution',
    action: 'publishing_profile.created',
    summary: `Publishing profile ${username} created${provider.id === 'simulator' ? ' in the simulator' : ' on Upload-Post'}.`,
    subjectType: 'publishing_profile',
    subjectId: username,
  });
  return syncAccounts(ctx);
}

const connectSchema = z.object({
  profile: profileNameSchema,
  platforms: z.array(z.enum(PUBLISH_PLATFORMS as unknown as [PublishPlatform, ...PublishPlatform[]])).min(1, 'Choose at least one platform.'),
});

/**
 * A fresh link for the owner to connect social accounts to a profile (Upload-Post's hosted
 * page, valid 48 hours). The link itself is never logged. Owner only (W2: account connections).
 */
export async function createConnectUrl(
  ctx: Ctx,
  input: { profile: string; platforms: PublishPlatform[]; redirectUrl?: string },
): Promise<{ url: string; expiresAt: Date; simulated: boolean }> {
  requireRole(ctx, 'owner');
  const parsed = connectSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the profile and platforms.');
  const provider = await publishingProviderFor(ctx);
  const known = await provider.listProfiles();
  if (!known.some((p) => p.username.toLowerCase() === parsed.data.profile.toLowerCase())) throw new NotFoundError('Publishing profile');
  const redirectUrl = input.redirectUrl ?? `${appUrl()}/app/publish/accounts?connected=1`;
  const link = await provider.connectUrl(parsed.data.profile, { redirectUrl, platforms: parsed.data.platforms });
  await logActivity(ctx, {
    workflow: 'distribution',
    action: 'publishing_profile.connect_link',
    summary: `Connect link created for ${parsed.data.profile} (${parsed.data.platforms.map((p) => CHANNEL_LABEL[p]).join(', ')}).`,
    subjectType: 'publishing_profile',
    subjectId: parsed.data.profile,
  });
  return { url: link.url, expiresAt: link.expiresAt, simulated: provider.id === 'simulator' };
}

/**
 * Upload-Post connection status for the accounts page, without a network call (the key check
 * runs on "Check accounts", so opening the page never counts against a bad key's lockout).
 */
export async function publishingConnection(ctx: Ctx): Promise<ConnectionStatus> {
  requireRole(ctx, 'viewer');
  return describePublishingConnection(ctx, { check: false });
}
