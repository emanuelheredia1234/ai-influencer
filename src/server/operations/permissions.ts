/**
 * Permissions (REQUIREMENTS W2): the four tiers, explained, and automation scopes granted and
 * revoked through core policy. The rules themselves live in core (`requiresOwnerApproval`,
 * `checkAutomation`, `raiseStop`); this module describes them and validates the owner's form.
 */
import { z } from 'zod';
import { ValidationError } from '@/lib/errors';
import { DAY } from '@/lib/time';
import {
  AUTOMATABLE_ACTIONS,
  grantAutomationScope,
  listAutomationScopes,
  OWNER_APPROVAL_ACTIONS,
  PRIVATE_ACTIONS,
  requireRole,
  revokeAutomationScope,
  type AutomationScope,
  type Ctx,
} from '@/server/core';
import { readNamedAccounts, type AccountOption } from './external-reads';

export const ACTION_LABEL: Record<string, string> = {
  'research.run': 'Research permitted alternatives',
  'script.draft': 'Draft scripts',
  'receipt.reconcile': 'Reconcile receipts and payments',
  'preview.create': 'Create previews within the reserved allowance',
  'product.create': 'Add a new product',
  'presenter.voice': 'Use a new voice',
  'presenter.likeness': 'Use a new likeness',
  'claim.approve': 'Approve a claim',
  'account.connect': 'Connect an account',
  'price.change': 'Change a price',
  'spend.increase': 'Increase spending',
  'publication.first_release': 'Make the first public release',
  'publication.publish': 'Publish an approved post',
  'publication.schedule': 'Schedule an approved post',
  'render.create': 'Render an approved script',
};

export interface PermissionTier {
  key: 'private' | 'approval' | 'scope' | 'stop';
  title: string;
  body: string;
  items: { label: string; code?: string }[];
}

/** The four default tiers for the first campaign (REQUIREMENTS W2). */
export const PERMISSION_TIERS: PermissionTier[] = [
  {
    key: 'private',
    title: '1. Run privately',
    body: 'The studio does these on its own, inside a reserved allowance, and writes each one to the activity log.',
    items: PRIVATE_ACTIONS.map((code) => ({ code, label: ACTION_LABEL[code] ?? code })),
  },
  {
    key: 'approval',
    title: '2. Request approval',
    body: 'These always wait for you, with the preview, the evidence and the total cost in front of you. No automation scope can cover them.',
    items: OWNER_APPROVAL_ACTIONS.map((code) => ({ code, label: ACTION_LABEL[code] ?? code })),
  },
  {
    key: 'scope',
    title: '3. Automate by scope',
    body: 'After a successful pilot you can let the studio repeat one action on one named account, inside a time window, a maximum cost and a number of actions. Platform requirements are checked again at each run, and a revoked permission stops it.',
    items: AUTOMATABLE_ACTIONS.map((code) => ({ code, label: ACTION_LABEL[code] ?? code })),
  },
  {
    key: 'stop',
    title: '4. Always stop',
    body: 'The studio stops, holds what is affected and puts a HELD row in your queue. Fictitious testimonials and unsupported outcomes are rejected outright.',
    items: [
      { label: 'Identity or rights disputes' },
      { label: 'Unexplained spending' },
      { label: 'Conflicting prices' },
      { label: 'Repeated failures' },
    ],
  },
];

export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const scopeFormSchema = z
  .object({
    action: z.enum(AUTOMATABLE_ACTIONS, { error: 'Choose the action.' }),
    connectedAccountId: z.string().trim().max(64).optional(),
    days: z
      .array(z.coerce.number().int().min(0).max(6), { error: 'Choose at least one day.' })
      .min(1, 'Choose at least one day.')
      .or(z.coerce.number().int().min(0).max(6).transform((d) => [d])),
    startHour: z.coerce.number({ error: 'Choose a start hour.' }).int().min(0).max(23),
    endHour: z.coerce.number({ error: 'Choose an end hour.' }).int().min(1).max(24),
    maxCostMinor: z.number().int().min(0, 'The maximum cost cannot be negative.').max(100_000_000),
    maxActions: z.coerce.number({ error: 'Enter how many actions.' }).int().min(1, 'Allow at least one action.').max(1000),
    validDays: z.coerce.number({ error: 'Enter how many days.' }).int().min(1, 'At least one day.').max(365, 'At most a year.'),
  })
  .refine((v) => v.startHour !== v.endHour, { message: 'Start and end hour must differ.', path: ['endHour'] });

export type ScopeFormInput = z.input<typeof scopeFormSchema>;

/** Grant a scope from the owner's form. Owner only; the account must be one of this workspace's. */
export async function grantScope(ctx: Ctx, raw: ScopeFormInput): Promise<AutomationScope> {
  requireRole(ctx, 'owner');
  const parsed = scopeFormSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the scope.', { fieldErrors: z.flattenError(parsed.error).fieldErrors });
  }
  const input = parsed.data;
  const accountId = input.connectedAccountId || null;
  if (input.action !== 'render.create' && !accountId) {
    throw new ValidationError('Name the account this scope covers.', { fieldErrors: { connectedAccountId: ['Choose an account.'] } });
  }
  if (accountId && !(await readNamedAccounts(ctx)).some((a) => a.id === accountId)) {
    throw new ValidationError('Choose one of this workspace’s accounts.', { fieldErrors: { connectedAccountId: ['Choose an account.'] } });
  }
  const now = ctx.now();
  return grantAutomationScope(ctx, {
    action: input.action,
    connectedAccountId: accountId,
    timeWindow: { days: input.days, startHour: input.startHour, endHour: input.endHour },
    maxCostMinor: input.maxCostMinor,
    maxActions: input.maxActions,
    validFrom: now,
    validUntil: new Date(now.getTime() + input.validDays * DAY),
  });
}

export async function revokeScope(ctx: Ctx, scopeId: string): Promise<AutomationScope> {
  requireRole(ctx, 'owner');
  return revokeAutomationScope(ctx, z.string().min(1).max(64).parse(scopeId));
}

export interface ScopeView extends AutomationScope {
  accountLabel: string | null;
  actionLabel: string;
  /** active, revoked, expired (by status or by date), or used up. */
  state: 'active' | 'revoked' | 'expired' | 'used_up' | 'not_started';
  windowText: string;
}

function windowText(w: AutomationScope['timeWindow']): string {
  const days = w.days.length === 7 ? 'Every day' : w.days.map((d) => DAY_LABELS[d] ?? String(d)).join(', ');
  const hh = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;
  return `${days}, ${hh(w.startHour)}–${w.endHour === 24 ? '24:00' : hh(w.endHour)}`;
}

/** Scopes with their account, plain window and state, for the permissions page. */
export async function listScopes(ctx: Ctx): Promise<{ scopes: ScopeView[]; accounts: AccountOption[] }> {
  requireRole(ctx, 'viewer');
  const scopes = await listAutomationScopes(ctx);
  const accounts = await readNamedAccounts(ctx);
  const now = ctx.now().getTime();
  return {
    accounts,
    scopes: scopes
      .map((s) => ({
        ...s,
        accountLabel: s.connectedAccountId ? (accounts.find((a) => a.id === s.connectedAccountId)?.label ?? 'Removed account') : null,
        actionLabel: ACTION_LABEL[s.action] ?? s.action,
        state: (s.status === 'revoked'
          ? 'revoked'
          : s.status === 'expired' || s.validUntil.getTime() <= now
            ? 'expired'
            : s.validFrom.getTime() > now
              ? 'not_started'
              : s.usedActions >= s.maxActions
                ? 'used_up'
                : 'active') as ScopeView['state'],
        windowText: windowText(s.timeWindow),
      }))
      .reverse(),
  };
}
