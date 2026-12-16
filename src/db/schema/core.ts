import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AccountCapabilities, Role, WorkspaceSettings } from '../types';

/* Column helpers shared by every schema file. */
export const pk = () => text('id').primaryKey();
export const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
export const createdAt = () => ts('created_at').notNull().defaultNow();
export const updatedAt = () => ts('updated_at').notNull().defaultNow();

/* ───────────── identity (not workspace-scoped) ───────────── */

export const users = pgTable(
  'users',
  {
    id: pk(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    isDemo: boolean('is_demo').notNull().default(false),
    createdAt: createdAt(),
    lastLoginAt: ts('last_login_at'),
  },
  (t) => [uniqueIndex('users_email_uq').on(t.email)],
);

export const workspaces = pgTable(
  'workspaces',
  {
    id: pk(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    /** Demo workspaces hold simulated data, are labeled everywhere and can only use simulators. */
    isDemo: boolean('is_demo').notNull().default(false),
    /**
     * May fall back to the deployment's environment keys (providers/credentials.ts). Set only by
     * the system for the first account's workspace; workspaces from open sign-up stay false.
     */
    usesDeploymentKeys: boolean('uses_deployment_keys').notNull().default(false),
    settings: jsonb('settings').$type<WorkspaceSettings>().notNull(),
    /** Pause control (REQUIREMENTS W3): marketing work stops, essential work continues. */
    pausedAt: ts('paused_at'),
    pausedBy: text('paused_by'),
    pauseReason: text('pause_reason'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('workspaces_slug_uq').on(t.slug)],
);

/** Reference helper for workspace-scoped tables. Every such table gets a row-level policy. */
export const workspaceId = () =>
  text('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' });

export const memberships = pgTable(
  'memberships',
  {
    workspaceId: workspaceId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<Role>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index('memberships_user_idx').on(t.userId)],
);

export const sessions = pgTable(
  'sessions',
  {
    /** sha256 of the opaque cookie token; the raw token is never stored. */
    id: pk(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Active workspace for this session. Not a tenant column: sessions are identity records. */
    activeWorkspaceId: text('active_workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const invites = pgTable(
  'invites',
  {
    id: pk(),
    workspaceId: workspaceId(),
    email: text('email').notNull(),
    role: text('role').$type<Role>().notNull(),
    tokenHash: text('token_hash').notNull(),
    createdBy: text('created_by').notNull(),
    expiresAt: ts('expires_at').notNull(),
    acceptedAt: ts('accepted_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('invites_token_uq').on(t.tokenHash),
    // One unanswered invitation per workspace and email: a newer one replaces it in place.
    uniqueIndex('invites_pending_uq')
      .on(t.workspaceId, t.email)
      .where(sql`accepted_at is null`),
  ],
);

/* ───────────── workspace and rights ───────────── */

/**
 * A connected external account with its permitted scope (REQUIREMENTS R2 "Workspace and rights").
 * provider = upload_post | stripe | mock_pay | seller_feed | llm | email
 */
export const connectedAccounts = pgTable(
  'connected_accounts',
  {
    id: pk(),
    workspaceId: workspaceId(),
    provider: text('provider').notNull(),
    /** api_key (workspace-level credential) or social_account (one platform identity under a profile). */
    kind: text('kind').$type<'api_key' | 'social_account' | 'feed'>().notNull(),
    label: text('label').notNull(),
    /** Provider-side reference, e.g. the Upload-Post profile username. */
    externalRef: text('external_ref'),
    platform: text('platform'),
    handle: text('handle'),
    status: text('status')
      .$type<'connected' | 'needs_reauth' | 'revoked' | 'error' | 'pending'>()
      .notNull()
      .default('pending'),
    /** True while the connection uses test or simulator credentials (REQUIREMENTS I3). */
    isTest: boolean('is_test').notNull().default(false),
    /** AES-256-GCM ciphertext. Credentials never leave the server. */
    secretEncrypted: text('secret_encrypted'),
    /** Actions the owner permitted on this account, e.g. ["export","publish","schedule"]. */
    permittedScope: jsonb('permitted_scope').$type<string[]>().notNull().default([]),
    capabilities: jsonb('capabilities').$type<AccountCapabilities>().notNull().default({}),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    ownerUserId: text('owner_user_id'),
    expiresAt: ts('expires_at'),
    lastCheckedAt: ts('last_checked_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('connected_accounts_ws_idx').on(t.workspaceId, t.provider),
    uniqueIndex('connected_accounts_identity_uq').on(t.workspaceId, t.provider, t.kind, t.externalRef, t.platform),
  ],
);

/**
 * A right to use something: sample pages of a paid file, a licensed voice, a likeness, music,
 * a testimonial. Source, owner, expiry and allowed use are recorded. Revoking a grant pauses
 * everything that depends on it.
 */
export const rightsGrants = pgTable(
  'rights_grants',
  {
    id: pk(),
    workspaceId: workspaceId(),
    subjectType: text('subject_type')
      .$type<'sample_pages' | 'asset' | 'voice' | 'likeness' | 'music' | 'testimonial' | 'source'>()
      .notNull(),
    subjectId: text('subject_id'),
    productId: text('product_id'),
    /** Who holds the right (e.g. "Owner", "Licensor name"). */
    grantor: text('grantor').notNull(),
    /** How the right was obtained (e.g. "Owner confirmation in setup", "License #…"). */
    source: text('source').notNull(),
    allowedUse: text('allowed_use').notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').$type<'pending' | 'active' | 'revoked' | 'expired'>().notNull().default('pending'),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
    revokedBy: text('revoked_by'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('rights_grants_ws_idx').on(t.workspaceId, t.subjectType, t.subjectId)],
);

/**
 * "Automate by scope" (REQUIREMENTS W2.3): after a successful pilot the owner authorizes named
 * accounts, actions, time windows and a maximum cost.
 */
export const automationScopes = pgTable(
  'automation_scopes',
  {
    id: pk(),
    workspaceId: workspaceId(),
    connectedAccountId: text('connected_account_id'),
    /** e.g. publication.publish, publication.schedule, render.create */
    action: text('action').notNull(),
    /** Allowed local days/hours, e.g. { days:[1,2,3,4,5], startHour:8, endHour:20 }. */
    timeWindow: jsonb('time_window')
      .$type<{ days: number[]; startHour: number; endHour: number }>()
      .notNull(),
    maxCostMinor: integer('max_cost_minor').notNull().default(0),
    maxActions: integer('max_actions').notNull().default(0),
    usedActions: integer('used_actions').notNull().default(0),
    usedCostMinor: integer('used_cost_minor').notNull().default(0),
    validFrom: ts('valid_from').notNull(),
    validUntil: ts('valid_until').notNull(),
    status: text('status').$type<'active' | 'revoked' | 'expired'>().notNull().default('active'),
    grantedBy: text('granted_by').notNull(),
    revokedAt: ts('revoked_at'),
    createdAt: createdAt(),
  },
  (t) => [index('automation_scopes_ws_idx').on(t.workspaceId, t.action, t.status)],
);
