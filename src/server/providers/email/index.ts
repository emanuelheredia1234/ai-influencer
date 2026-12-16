/**
 * Email provider (ARCHITECTURE §7 email/).
 *
 * - `resend`: used when a Resend key resolves (`resolveCredential(ctx, 'resend')`), EMAIL_FROM
 *   is set and the workspace is not a demo. Plain `fetch`, Bearer key, optional
 *   Idempotency-Key. EMAIL_PROVIDER=log forces the log provider.
 * - `log`: sends nothing. It keeps the most recent messages in `simulator_records` so tests and
 *   the mock checkout page can show "what would have been sent", and writes one console line
 *   with the address masked and no body.
 *
 * Provider error bodies are untrusted: only a sanitised error name is kept, never the message,
 * and any `feedback` field is dropped.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { currentScope, schema as dbSchema } from '@/db/client';
import { maskSecret } from '@/lib/crypto';
import { env } from '@/lib/env';
import { AppError, ValidationError } from '@/lib/errors';
import { contentHash } from '@/lib/hash';
import { randomToken } from '@/lib/ids';
import { logActivity, type Ctx } from '@/server/core';
import { resolveCredential } from '../credentials';
import type { ConnectionStatus } from '../types';

const { simulatorRecords } = dbSchema;

export type EmailProviderId = 'log' | 'resend';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailSendOptions {
  /** Same key → same message, sent once (Resend Idempotency-Key; the log provider dedupes too). */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface EmailProvider {
  id: EmailProviderId;
  send(message: EmailMessage, opts?: EmailSendOptions): Promise<{ providerMessageId: string }>;
}

export interface EmailTransportOptions {
  fetch?: typeof fetch;
  /** Resend request timeout. Default 30 s. */
  timeoutMs?: number;
}

export type EmailErrorCode = 'auth' | 'invalid_request' | 'rate_limited' | 'quota_exceeded' | 'idempotency_conflict' | 'unavailable' | 'cancelled';

const EMAIL_HTTP_STATUS: Record<EmailErrorCode, number> = {
  auth: 502,
  invalid_request: 502,
  rate_limited: 429,
  quota_exceeded: 502,
  idempotency_conflict: 409,
  unavailable: 503,
  cancelled: 499,
};

/** A failed send. The message is ours; the provider's text is never copied in. */
export class EmailError extends AppError {
  declare readonly code: EmailErrorCode;
  readonly provider: EmailProviderId;
  readonly providerStatus: number | null;
  readonly retryable: boolean;

  constructor(provider: EmailProviderId, code: EmailErrorCode, message: string, providerStatus: number | null = null) {
    super(code, message, EMAIL_HTTP_STATUS[code], { provider, providerStatus });
    this.provider = provider;
    this.providerStatus = providerStatus;
    this.retryable = code === 'rate_limited' || code === 'unavailable';
  }
}

/* ───────────── helpers ───────────── */

/** `jane.doe@example.com` → `j•••@e•••.com`. Used for every console line and activity entry. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '•••';
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}•••@${host.slice(0, 1)}•••${tld}`;
}

const MessageSchema = z.object({
  to: z.email().max(320),
  subject: z
    .string()
    .min(1)
    .max(200)
    .refine((s) => !/[\r\n]/.test(s), 'Subject cannot contain line breaks.'),
  text: z.string().min(1).max(200_000),
  html: z.string().max(500_000).optional(),
});

const IdempotencyKeySchema = z.string().min(1).max(256).regex(/^[\x21-\x7E]+$/, 'Idempotency key must be printable ASCII without spaces.');

function checkMessage(message: EmailMessage): EmailMessage {
  const parsed = MessageSchema.safeParse(message);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ValidationError(`Email ${issue?.path.join('.') || 'message'}: ${issue?.message ?? 'is invalid'}`);
  }
  return parsed.data;
}

/* ───────────── log provider (simulator) ───────────── */

export const OUTBOX_LIMIT = 50;
const OUTBOX = { provider: 'email', kind: 'outbox' } as const;

const OutboxRecordSchema = z.object({
  to: z.string(),
  subject: z.string(),
  text: z.string(),
  html: z.string().nullable(),
  kind: z.string(),
  orderId: z.string().nullable(),
  sentAt: z.string(),
  seq: z.number().int(),
});

export interface SimulatedEmail {
  providerMessageId: string;
  to: string;
  subject: string;
  text: string;
  html: string | null;
  kind: string;
  orderId: string | null;
  sentAt: Date;
}

interface LogMeta {
  kind: string;
  orderId: string | null;
}

/** Insert-or-find one outbox record, then trim the outbox to the newest OUTBOX_LIMIT. */
async function storeInOutbox(ctx: Ctx, message: EmailMessage, meta: LogMeta, idempotencyKey: string | undefined): Promise<string> {
  return ctx.db(async (tx) => {
    const where = and(
      eq(simulatorRecords.workspaceId, ctx.workspaceId),
      eq(simulatorRecords.provider, OUTBOX.provider),
      eq(simulatorRecords.kind, OUTBOX.kind),
    );
    const existing = await tx.select({ id: simulatorRecords.id, data: simulatorRecords.data }).from(simulatorRecords).where(where);
    const seqs = existing.map((r) => ({ id: r.id, seq: OutboxRecordSchema.safeParse(r.data).data?.seq ?? 0 }));
    const seq = seqs.reduce((max, r) => Math.max(max, r.seq), 0) + 1;
    const now = ctx.now();
    const providerMessageId = idempotencyKey
      ? `log_${contentHash({ w: ctx.workspaceId, k: idempotencyKey }).slice(0, 24)}`
      : `log_${contentHash({ w: ctx.workspaceId, t: now.toISOString(), s: seq, to: message.to, subject: message.subject }).slice(0, 24)}`;
    const data: z.infer<typeof OutboxRecordSchema> = {
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html ?? null,
      kind: meta.kind,
      orderId: meta.orderId,
      sentAt: now.toISOString(),
      seq,
    };
    const inserted = await tx
      .insert(simulatorRecords)
      .values({
        id: `sim_${randomToken(16)}`,
        workspaceId: ctx.workspaceId,
        ...OUTBOX,
        key: providerMessageId,
        data,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: simulatorRecords.id });
    if (inserted.length > 0) {
      const all = [...seqs, { id: inserted[0]!.id, seq }].sort((a, b) => b.seq - a.seq);
      const drop = all.slice(OUTBOX_LIMIT).map((r) => r.id);
      if (drop.length > 0) await tx.delete(simulatorRecords).where(and(where, inArray(simulatorRecords.id, drop)));
      console.info(`[email:log] ${meta.kind} to ${maskEmail(message.to)} not sent (log provider), id ${providerMessageId}`);
    }
    return providerMessageId;
  });
}

function createLogProvider(ctx: Ctx, meta: LogMeta = { kind: 'message', orderId: null }): EmailProvider {
  return {
    id: 'log',
    async send(message, opts) {
      const checked = checkMessage(message);
      const key = opts?.idempotencyKey ? IdempotencyKeySchema.parse(opts.idempotencyKey) : undefined;
      if (opts?.signal?.aborted) throw new EmailError('log', 'cancelled', 'The email was cancelled.');
      return { providerMessageId: await storeInOutbox(ctx, checked, meta, key) };
    },
  };
}

/** The newest messages the log provider kept, newest first. */
export async function listSimulatedEmails(ctx: Ctx, opts: { limit?: number; orderId?: string } = {}): Promise<SimulatedEmail[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20), 1), OUTBOX_LIMIT);
  const rows = await ctx.db((tx) =>
    tx
      .select()
      .from(simulatorRecords)
      .where(
        and(
          eq(simulatorRecords.workspaceId, ctx.workspaceId),
          eq(simulatorRecords.provider, OUTBOX.provider),
          eq(simulatorRecords.kind, OUTBOX.kind),
        ),
      ),
  );
  const parsed: (SimulatedEmail & { seq: number })[] = [];
  for (const row of rows) {
    const r = OutboxRecordSchema.safeParse(row.data);
    if (!r.success) continue;
    if (opts.orderId && r.data.orderId !== opts.orderId) continue;
    parsed.push({ providerMessageId: row.key, ...r.data, sentAt: new Date(r.data.sentAt) });
  }
  // Newest first; the sequence number orders messages written at the same instant.
  parsed.sort((a, b) => b.seq - a.seq);
  return parsed.slice(0, limit).map(({ seq: _seq, ...email }) => email);
}

/* ───────────── Resend ───────────── */

export const RESEND_API_URL = 'https://api.resend.com/emails';

const ResendSuccessSchema = z.object({ id: z.string().min(1).max(200) });
const ResendErrorSchema = z.looseObject({
  statusCode: z.number().optional(),
  name: z.string().optional(),
  message: z.unknown().optional(),
});

/**
 * Strip fields that must never be stored or shown (`feedback`, which some providers address to
 * AI agents) and keep only a sanitised error name.
 */
export function sanitizeProviderErrorBody(raw: string): { name: string | null } {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { name: null };
  }
  if (body && typeof body === 'object' && 'feedback' in body) {
    const { feedback: _dropped, ...rest } = body as Record<string, unknown>;
    body = rest;
  }
  const parsed = ResendErrorSchema.safeParse(body);
  const name = parsed.success ? parsed.data.name : undefined;
  return { name: name && /^[a-z_]{1,60}$/.test(name) ? name : null };
}

/** Resend error names that mean the key itself was rejected. */
const AUTH_ERROR_NAMES = new Set(['missing_api_key', 'invalid_api_key', 'restricted_api_key', 'suspended_api_key']);

export function mapResendError(status: number, raw: string): EmailError {
  const { name } = sanitizeProviderErrorBody(raw);
  const label = `Resend returned HTTP ${status}${name ? ` (${name})` : ''}.`;
  if (name && AUTH_ERROR_NAMES.has(name)) {
    return new EmailError('resend', 'auth', `${label} The API key was rejected.`, status);
  }
  // Resend answers 403 validation_error when the sender domain is not verified or the account is
  // in testing mode (it may only send to the owner's own address). The key itself is fine.
  if (name === 'validation_error') {
    const why =
      status === 403
        ? 'The sender is not allowed: verify the EMAIL_FROM domain in Resend, or leave testing mode to send to other addresses.'
        : 'The message was rejected.';
    return new EmailError('resend', 'invalid_request', `${label} ${why}`, status);
  }
  if (status === 401 || status === 403) {
    return new EmailError('resend', 'auth', `${label} The API key was rejected.`, status);
  }
  if (name === 'daily_quota_exceeded' || name === 'monthly_quota_exceeded') {
    return new EmailError('resend', 'quota_exceeded', `${label} The sending quota is used up.`, status);
  }
  if (status === 429) return new EmailError('resend', 'rate_limited', `${label} Rate limited.`, status);
  if (status === 409 || (name ?? '').startsWith('invalid_idempotent') || name === 'concurrent_idempotent_requests') {
    return new EmailError('resend', 'idempotency_conflict', `${label} The idempotency key was reused for a different message, or is still in use.`, status);
  }
  if (status >= 500) return new EmailError('resend', 'unavailable', `${label} The service is unavailable.`, status);
  return new EmailError('resend', 'invalid_request', `${label} The message was rejected.`, status);
}

export function buildResendRequest(from: string, message: EmailMessage) {
  return {
    from,
    to: [message.to],
    subject: message.subject,
    text: message.text,
    ...(message.html ? { html: message.html } : {}),
  };
}

function createResendProvider(apiKey: string, from: string, transport: EmailTransportOptions): EmailProvider {
  const doFetch = transport.fetch ?? fetch;
  const timeoutMs = transport.timeoutMs ?? 30_000;
  return {
    id: 'resend',
    async send(message, opts) {
      const checked = checkMessage(message);
      const key = opts?.idempotencyKey ? IdempotencyKeySchema.parse(opts.idempotencyKey) : undefined;
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = opts?.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
      let res: Response;
      let raw: string;
      try {
        res = await doFetch(RESEND_API_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            ...(key ? { 'idempotency-key': key } : {}),
          },
          body: JSON.stringify(buildResendRequest(from, checked)),
          signal,
        });
        raw = await res.text();
      } catch {
        if (opts?.signal?.aborted) throw new EmailError('resend', 'cancelled', 'The email was cancelled.');
        if (deadline.aborted) throw new EmailError('resend', 'unavailable', 'Resend did not answer in time.');
        throw new EmailError('resend', 'unavailable', 'Resend could not be reached.');
      }
      if (!res.ok) throw mapResendError(res.status, raw);
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
      const parsed = ResendSuccessSchema.safeParse(json);
      if (!parsed.success) throw new EmailError('resend', 'unavailable', 'Resend answered in an unexpected shape.', res.status);
      return { providerMessageId: parsed.data.id };
    },
  };
}

/* ───────────── selection and sending ───────────── */

/** Resend when a key and EMAIL_FROM exist and the workspace is not a demo; otherwise log. */
export async function getEmailProvider(ctx: Ctx, transport: EmailTransportOptions = {}): Promise<EmailProvider> {
  return (await selectEmailProvider(ctx, transport)).provider;
}

async function selectEmailProvider(
  ctx: Ctx,
  transport: EmailTransportOptions,
  meta?: LogMeta,
): Promise<{ provider: EmailProvider; masked: string | null; source: 'workspace' | 'environment' | 'none' }> {
  if (!ctx.workspace.isDemo && env.emailProvider !== 'log') {
    const credential = await resolveCredential(ctx, 'resend');
    const from = env.emailFrom;
    if (credential && from) {
      return { provider: createResendProvider(credential.secret, from, transport), masked: maskSecret(credential.secret), source: credential.source };
    }
  }
  return { provider: createLogProvider(ctx, meta), masked: null, source: 'none' };
}

export interface SendEmailInput extends EmailMessage {
  /** What the email is, e.g. `delivery`, `refund`, `invite`. Logged; never the address. */
  kind: string;
  orderId?: string | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SendEmailResult {
  provider: EmailProviderId;
  providerMessageId: string;
  simulated: boolean;
}

/**
 * Send one email and log it to the activity trail (no address, no body). Do not call inside an
 * open `ctx.db`: Resend is a network call.
 */
export async function sendEmail(ctx: Ctx, input: SendEmailInput, transport: EmailTransportOptions = {}): Promise<SendEmailResult> {
  if (!/^[a-z][a-z0-9_.-]{0,59}$/.test(input.kind)) throw new ValidationError('Email kind must be a short lowercase label.');
  if (currentScope()) throw new Error('sendEmail must not run inside a database transaction: it may wait on the network.');
  const meta: LogMeta = { kind: input.kind, orderId: input.orderId ?? null };
  const { provider } = await selectEmailProvider(ctx, transport, meta);
  const { providerMessageId } = await provider.send(
    { to: input.to, subject: input.subject, text: input.text, ...(input.html ? { html: input.html } : {}) },
    { idempotencyKey: input.idempotencyKey, signal: input.signal },
  );
  const simulated = provider.id === 'log';
  await logActivity(ctx, {
    workflow: 'commerce',
    action: simulated ? 'email.simulated' : 'email.sent',
    summary: simulated
      ? `Email "${input.kind}" recorded in the test outbox (not sent).`
      : `Email "${input.kind}" sent through Resend.`,
    subjectType: 'email',
    subjectId: providerMessageId,
    orderId: input.orderId ?? null,
    detail: { provider: provider.id, kind: input.kind, providerMessageId, to: maskEmail(input.to) },
  });
  return { provider: provider.id, providerMessageId, simulated };
}

/** What Settings → Connections shows for email. Makes no network call. */
export async function describeEmailConnection(ctx: Ctx): Promise<ConnectionStatus> {
  if (ctx.workspace.isDemo) {
    return { key: 'email', label: 'Test outbox', mode: 'simulated', source: 'none', detail: 'The sample workspace never sends email; messages are kept in a test outbox.' };
  }
  if (env.emailProvider === 'log') {
    return { key: 'email', label: 'Test outbox', mode: 'simulated', source: 'none', detail: 'EMAIL_PROVIDER is set to log: emails are kept in a test outbox, not sent.' };
  }
  const credential = await resolveCredential(ctx, 'resend');
  const from = env.emailFrom;
  if (credential && from) {
    return {
      key: 'email',
      label: 'Resend',
      mode: 'live',
      source: credential.source,
      masked: maskSecret(credential.secret),
      detail: `Delivery emails are sent through Resend from ${from}.`,
    };
  }
  if (credential) {
    return {
      key: 'email',
      label: 'Test outbox',
      mode: 'simulated',
      source: 'none',
      detail: 'A Resend key is set but no sender address, so emails are kept in a test outbox, not sent.',
      action: 'Set EMAIL_FROM to a verified sender address.',
    };
  }
  return {
    key: 'email',
    label: 'Test outbox',
    mode: 'simulated',
    source: 'none',
    detail: 'No email provider is connected, so customers receive no email; messages are kept in a test outbox.',
    action: 'Add a Resend API key on Settings → Connections and set EMAIL_FROM.',
  };
}
