/**
 * Provider credentials. A workspace can store its own key (encrypted at rest, entered on
 * Settings → Connections). The deployment's environment variables apply only to the
 * deployment's own workspace (`workspaces.uses_deployment_keys`, set by the system for the first
 * account's workspace and never by a user): a workspace created later
 * through open sign-up never inherits the operator's keys, so it cannot see the operator's
 * Upload-Post profiles or create checkouts in the operator's Stripe account. Demo workspaces
 * never resolve a credential, so every provider falls back to its simulator.
 *
 * Secrets are returned only to server-side provider adapters. They are never logged, never
 * sent to the browser and never placed in model prompts.
 */
import { and, eq } from 'drizzle-orm';
import { schema } from '@/db/client';
import { decryptSecret, encryptSecret, maskSecret } from '@/lib/crypto';
import { ValidationError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { logActivity, requireRole, type Ctx } from '@/server/core';

const { connectedAccounts } = schema;

export const CREDENTIAL_PROVIDERS = {
  upload_post: { env: 'UPLOAD_POST_API_KEY', label: 'Upload-Post API key' },
  stripe: { env: 'STRIPE_SECRET_KEY', label: 'Stripe secret key' },
  stripe_webhook: { env: 'STRIPE_WEBHOOK_SECRET', label: 'Stripe webhook signing secret' },
  anthropic: { env: 'ANTHROPIC_API_KEY', label: 'Anthropic API key' },
  gemini: { env: 'GEMINI_API_KEY', label: 'Gemini API key' },
  resend: { env: 'RESEND_API_KEY', label: 'Resend API key' },
  xai: { env: 'XAI_API_KEY', label: 'xAI API key' },
  higgsfield: { env: 'HIGGSFIELD_API_KEY', label: 'Higgsfield API key (key ID:secret)' },
  higgsfield_webhook: { env: 'HIGGSFIELD_WEBHOOK_SECRET', label: 'Higgsfield webhook signing secret (whsec_…)' },
} as const;

export type CredentialProvider = keyof typeof CREDENTIAL_PROVIDERS;

export interface ResolvedCredential {
  secret: string;
  source: 'workspace' | 'environment';
  /** `connected_accounts.id` when the key is stored in the workspace. */
  accountId: string | null;
}

export interface CredentialSummary {
  provider: CredentialProvider;
  label: string;
  configured: boolean;
  source: 'workspace' | 'environment' | 'none';
  masked: string | null;
  updatedAt: Date | null;
}

/** The identity columns that make the unique index hold for a workspace-level key. */
const KEY_ROW = { kind: 'api_key' as const, externalRef: 'workspace', platform: 'all' };

function fromEnvironment(provider: CredentialProvider): string | null {
  const value = process.env[CREDENTIAL_PROVIDERS[provider].env]?.trim();
  return value ? value : null;
}

/** True for the deployment's own workspace, the only one that may use the environment keys. */
export function usesDeploymentKeys(ctx: Ctx): boolean {
  return !ctx.workspace.isDemo && ctx.workspace.usesDeploymentKeys;
}

function environmentKey(ctx: Ctx, provider: CredentialProvider): string | null {
  return usesDeploymentKeys(ctx) ? fromEnvironment(provider) : null;
}

async function storedRow(ctx: Ctx, provider: CredentialProvider) {
  return ctx.db(async (tx) => {
    const [row] = await tx
      .select()
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.workspaceId, ctx.workspaceId),
          eq(connectedAccounts.provider, provider),
          eq(connectedAccounts.kind, KEY_ROW.kind),
          eq(connectedAccounts.externalRef, KEY_ROW.externalRef),
          eq(connectedAccounts.platform, KEY_ROW.platform),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

function readStored(secretEncrypted: string | null): string | null {
  if (!secretEncrypted) return null;
  try {
    return decryptSecret(secretEncrypted);
  } catch {
    // Written under a different APP_SECRET: unusable until the owner enters the key again.
    return null;
  }
}

/** The credential a provider adapter should use, or null to use the simulator. */
export async function resolveCredential(ctx: Ctx, provider: CredentialProvider): Promise<ResolvedCredential | null> {
  if (ctx.workspace.isDemo) return null;
  const row = await storedRow(ctx, provider);
  const stored = row && row.status === 'connected' ? readStored(row.secretEncrypted) : null;
  if (stored && row) return { secret: stored, source: 'workspace', accountId: row.id };
  const fallback = environmentKey(ctx, provider);
  return fallback ? { secret: fallback, source: 'environment', accountId: null } : null;
}

/** What Settings → Connections shows for one credential. Never includes the secret. */
export async function describeCredential(ctx: Ctx, provider: CredentialProvider): Promise<CredentialSummary> {
  const label = CREDENTIAL_PROVIDERS[provider].label;
  if (ctx.workspace.isDemo) return { provider, label, configured: false, source: 'none', masked: null, updatedAt: null };
  const row = await storedRow(ctx, provider);
  const stored = row && row.status === 'connected' ? readStored(row.secretEncrypted) : null;
  if (stored && row) {
    return { provider, label, configured: true, source: 'workspace', masked: maskSecret(stored), updatedAt: row.updatedAt };
  }
  const fallback = environmentKey(ctx, provider);
  if (fallback) return { provider, label, configured: true, source: 'environment', masked: maskSecret(fallback), updatedAt: null };
  return { provider, label, configured: false, source: 'none', masked: null, updatedAt: null };
}

/** Store (or replace) the workspace's own key. Owner only. */
export async function saveCredential(ctx: Ctx, provider: CredentialProvider, secret: string): Promise<CredentialSummary> {
  requireRole(ctx, 'owner');
  const value = secret.trim();
  if (value.length < 8 || value.length > 500 || /\s/.test(value)) {
    throw new ValidationError('That does not look like a key. Paste it exactly as the provider shows it.');
  }
  if (ctx.workspace.isDemo) {
    throw new ValidationError('The sample workspace always uses simulators. Add keys in your own workspace.');
  }
  const label = CREDENTIAL_PROVIDERS[provider].label;
  await ctx.db(async (tx) => {
    const existing = await storedRow(ctx, provider);
    const values = {
      label,
      status: 'connected' as const,
      secretEncrypted: encryptSecret(value),
      ownerUserId: ctx.actor.id,
      lastCheckedAt: null,
      updatedAt: ctx.now(),
    };
    if (existing) {
      await tx.update(connectedAccounts).set(values).where(eq(connectedAccounts.id, existing.id));
    } else {
      await tx.insert(connectedAccounts).values({
        id: newId('connectedAccount'),
        workspaceId: ctx.workspaceId,
        provider,
        ...KEY_ROW,
        ...values,
        createdAt: ctx.now(),
      });
    }
    await logActivity(ctx, {
      workflow: 'security',
      action: 'credential.saved',
      summary: `${label} saved (${maskSecret(value)}).`,
      subjectType: 'connection',
      subjectId: provider,
    });
  });
  return describeCredential(ctx, provider);
}

/** Remove the workspace's own key. In the deployment's own workspace the environment key, if any, applies again. Owner only. */
export async function removeCredential(ctx: Ctx, provider: CredentialProvider): Promise<boolean> {
  requireRole(ctx, 'owner');
  return ctx.db(async (tx) => {
    const existing = await storedRow(ctx, provider);
    if (!existing) return false;
    await tx.delete(connectedAccounts).where(eq(connectedAccounts.id, existing.id));
    await logActivity(ctx, {
      workflow: 'security',
      action: 'credential.removed',
      summary: `${CREDENTIAL_PROVIDERS[provider].label} removed from this workspace.`,
      subjectType: 'connection',
      subjectId: provider,
    });
    return true;
  });
}
