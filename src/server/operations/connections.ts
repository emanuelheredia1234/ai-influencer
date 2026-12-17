/**
 * Settings → Connections (REQUIREMENTS I3, R5, ARCHITECTURE §7, §11): every provider's status
 * (live, test, simulated or error), the database engine and its row-level security mode, the
 * storage driver and where the app secret comes from, plus the list of connections still on
 * test credentials. Secrets never appear here: only masked values from the providers.
 */
import { z } from 'zod';
import { getEngine } from '@/db/client';
import { appSecretSource } from '@/lib/crypto';
import { ValidationError } from '@/lib/errors';
import { logActivity, requireRole, storageDriverName, type Ctx } from '@/server/core';
import { CREDENTIAL_PROVIDERS, describeCredential, removeCredential, saveCredential, type CredentialProvider, type CredentialSummary } from '@/server/providers/credentials';
import { describeEmailConnection } from '@/server/providers/email';
import { checkLlmConnection, describeLlmConnection } from '@/server/providers/llm';
import { describePaymentsConnection } from '@/server/providers/payments';
import { describePresenterVideoConnection } from '@/server/providers/presenter-video';
import { describePublishingConnection } from '@/server/providers/publishing';
import type { ConnectionMode, ConnectionStatus } from '@/server/providers/types';
import { describeVideoConnection } from '@/server/providers/video';

export interface ConnectionRow {
  key: ConnectionStatus['key'] | 'security' | 'app_secret';
  /** What it is for, e.g. "Model", "Payments". */
  role: string;
  label: string;
  mode: ConnectionMode;
  detail: string;
  source: ConnectionStatus['source'];
  masked?: string;
  action?: string;
  /** True when the provider offers a live check (`validate`). */
  canValidate: boolean;
}

export interface CredentialForm {
  provider: CredentialProvider;
  label: string;
  /** Which connection row the key belongs to. */
  connection: ConnectionRow['key'];
  summary: CredentialSummary;
}

export interface ConnectionsOverview {
  rows: ConnectionRow[];
  /** REQUIREMENTS I3: connections still on test credentials or simulators. */
  stillOnTest: { role: string; label: string; mode: ConnectionMode; why: string }[];
  /** Workspace keys (masked), for the owner's forms. Empty for other roles. */
  credentials: CredentialForm[];
  isDemo: boolean;
}

const CREDENTIAL_CONNECTION: Record<CredentialProvider, ConnectionRow['key']> = {
  upload_post: 'publishing',
  stripe: 'payments',
  stripe_webhook: 'payments',
  anthropic: 'llm',
  gemini: 'llm',
  resend: 'email',
  xai: 'presenter_video',
  higgsfield: 'presenter_video',
  higgsfield_webhook: 'presenter_video',
};

function row(role: string, status: ConnectionStatus, canValidate = false): ConnectionRow {
  return {
    key: status.key,
    role,
    label: status.label,
    mode: status.mode,
    detail: status.detail,
    source: status.source,
    ...(status.masked ? { masked: status.masked } : {}),
    ...(status.action ? { action: status.action } : {}),
    canValidate,
  };
}

async function systemRows(): Promise<ConnectionRow[]> {
  const engine = await getEngine();
  const database: ConnectionRow =
    engine.kind === 'postgres'
      ? { key: 'database', role: 'Database', label: 'PostgreSQL', mode: 'live', source: 'environment', detail: 'A PostgreSQL server holds the data (DATABASE_URL).', canValidate: false }
      : {
          key: 'database',
          role: 'Database',
          label: 'Embedded PGlite',
          mode: 'test',
          source: 'none',
          detail: engine.durable
            ? 'An embedded PostgreSQL keeps the data in a folder on this server. Fine for trying the studio; use a PostgreSQL server in production.'
            : 'An embedded PostgreSQL keeps the data in memory only. Everything is lost on restart.',
          action: 'Set DATABASE_URL to a PostgreSQL server for production use.',
          canValidate: false,
        };
  const security: ConnectionRow =
    engine.rlsMode === 'role'
      ? {
          key: 'security',
          role: 'Workspace isolation',
          label: 'Row-level security',
          mode: 'live',
          source: 'none',
          detail: 'Every query is limited to its workspace twice: in the query and by a database policy.',
          canValidate: false,
        }
      : {
          key: 'security',
          role: 'Workspace isolation',
          label: 'Application checks only',
          mode: 'error',
          source: 'none',
          detail: 'The database did not allow the restricted role, so row-level policies are off. Queries are still limited to their workspace by the application.',
          action: 'Use a database user that can create and assume the studio_app role.',
          canValidate: false,
        };
  const driver = await storageDriverName();
  const storage: ConnectionRow =
    driver === 'db'
      ? { key: 'storage', role: 'File storage', label: 'Database storage', mode: 'live', source: 'none', detail: 'Uploaded files and renders are stored privately in the database.', canValidate: false }
      : driver === 'fs'
        ? {
            key: 'storage',
            role: 'File storage',
            label: 'Local folder',
            mode: 'test',
            source: 'environment',
            detail: 'Files are stored privately in a folder on this server (STORAGE_DIR). They are lost if the server is replaced.',
            action: 'Use the database driver (STORAGE_DRIVER=db) when running on a server that can be replaced.',
            canValidate: false,
          }
        : { key: 'storage', role: 'File storage', label: 'Memory', mode: 'simulated', source: 'none', detail: 'Files are kept in memory only (tests).', canValidate: false };
  const secret = appSecretSource();
  const appSecret: ConnectionRow =
    secret === 'env'
      ? { key: 'app_secret', role: 'App secret', label: 'Environment', mode: 'live', source: 'environment', detail: 'Sessions and stored keys are protected with APP_SECRET from the environment.', canValidate: false }
      : secret === 'fallback'
        ? {
            key: 'app_secret',
            role: 'App secret',
            label: 'Generated',
            mode: 'test',
            source: 'none',
            detail: 'APP_SECRET is not set, so a generated key stored in the database protects sessions and stored keys.',
            action: 'Set APP_SECRET (at least 32 characters) in the environment.',
            canValidate: false,
          }
        : { key: 'app_secret', role: 'App secret', label: 'Test key', mode: 'simulated', source: 'none', detail: 'A fixed key for tests.', canValidate: false };
  return [database, security, storage, appSecret];
}

function whyStillOnTest(r: ConnectionRow): string {
  if (r.mode === 'simulated') return r.action ?? `${r.role} is simulated: ${r.detail}`;
  return r.action ?? `${r.role} uses test credentials: ${r.detail}`;
}

/** Everything Settings → Connections shows. No network call. */
export async function connectionsOverview(ctx: Ctx): Promise<ConnectionsOverview> {
  requireRole(ctx, 'viewer');
  const providers: ConnectionRow[] = [
    row('Model', await describeLlmConnection(ctx), true),
    row('Video', await describeVideoConnection()),
    row('AI presenter', await describePresenterVideoConnection(ctx)),
    row('Payments', await describePaymentsConnection(ctx)),
    row('Publishing', await describePublishingConnection(ctx, { check: false }), true),
    row('Email', await describeEmailConnection(ctx)),
  ];
  const rows = [...providers, ...(await systemRows())];
  const isOwner = ctx.actor.type === 'user' ? ctx.actor.role === 'owner' : ctx.actor.type === 'system';
  const credentials: CredentialForm[] = [];
  if (isOwner) {
    for (const provider of Object.keys(CREDENTIAL_PROVIDERS) as CredentialProvider[]) {
      credentials.push({ provider, label: CREDENTIAL_PROVIDERS[provider].label, connection: CREDENTIAL_CONNECTION[provider], summary: await describeCredential(ctx, provider) });
    }
  }
  return {
    rows,
    stillOnTest: rows
      .filter((r) => r.mode === 'test' || r.mode === 'simulated')
      .map((r) => ({ role: r.role, label: r.label, mode: r.mode, why: whyStillOnTest(r) })),
    credentials,
    isDemo: ctx.workspace.isDemo,
  };
}

export const credentialProviderSchema = z.enum(Object.keys(CREDENTIAL_PROVIDERS) as [CredentialProvider, ...CredentialProvider[]], {
  error: 'Choose which key this is.',
});

/** Save a workspace key. Owner only. Returns the masked summary, never the value. */
export async function saveWorkspaceKey(ctx: Ctx, provider: string, secret: string): Promise<CredentialSummary> {
  requireRole(ctx, 'owner');
  const p = credentialProviderSchema.parse(provider);
  return saveCredential(ctx, p, secret);
}

/** Remove a workspace key; the environment key, if any, applies again. Owner only. */
export async function removeWorkspaceKey(ctx: Ctx, provider: string): Promise<boolean> {
  requireRole(ctx, 'owner');
  return removeCredential(ctx, credentialProviderSchema.parse(provider));
}

/**
 * Check a connection against its provider now (one small real call). Only the model and
 * publishing providers offer a check. Owner only.
 */
export async function validateConnection(ctx: Ctx, key: string): Promise<ConnectionRow> {
  requireRole(ctx, 'owner');
  let status: ConnectionStatus;
  let role: string;
  if (key === 'llm') {
    status = await checkLlmConnection(ctx);
    role = 'Model';
  } else if (key === 'publishing') {
    status = await describePublishingConnection(ctx);
    role = 'Publishing';
  } else {
    throw new ValidationError('That connection has no check.');
  }
  await logActivity(ctx, {
    workflow: 'security',
    action: 'connection.checked',
    subjectType: 'connection',
    subjectId: key,
    summary: `${role} connection checked: ${status.mode}.`,
    detail: { mode: status.mode, label: status.label },
  });
  return row(role, status, true);
}
