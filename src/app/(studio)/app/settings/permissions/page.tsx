import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { ACTION_LABEL, DAY_LABELS, listScopes, PERMISSION_TIERS, type ScopeView } from '@/server/operations';
import {
  ActionForm,
  Callout,
  Card,
  Checkbox,
  ConfirmButton,
  DataTable,
  Money,
  MoneyField,
  PageHeader,
  Select,
  StatusChip,
  SubmitButton,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import { grantScopeAction, revokeScopeAction } from '../actions';

export const metadata: Metadata = { title: 'Permissions' };

const HOURS = Array.from({ length: 25 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00` }));

/** The four permission tiers and the owner's automation scopes (REQUIREMENTS W2). */
export default async function PermissionsPage() {
  const ctx = await getPageCtx();
  const isOwner = ctx.actor.role === 'owner';
  const timeZone = ctx.workspace.settings.timezone;
  const currency = ctx.workspace.settings.currency;
  const { scopes, accounts } = await listScopes(ctx);

  const columns: Column<ScopeView>[] = [
    { key: 'action', header: 'Action', primary: true, cell: (s) => s.actionLabel },
    { key: 'account', header: 'Account', cell: (s) => s.accountLabel ?? 'No account' },
    { key: 'window', header: 'Time window', cell: (s) => s.windowText },
    { key: 'used', header: 'Actions used', numeric: true, cell: (s) => `${s.usedActions} / ${s.maxActions}` },
    {
      key: 'cost',
      header: 'Cost used',
      numeric: true,
      cell: (s) => (
        <>
          <Money minor={s.usedCostMinor} currency={currency} /> / <Money minor={s.maxCostMinor} currency={currency} />
        </>
      ),
    },
    { key: 'until', header: 'Until', cell: (s) => <Timestamp at={s.validUntil} timeZone={timeZone} mode="date" /> },
    { key: 'state', header: 'Status', cell: (s) => <StatusChip status={s.state === 'used_up' ? 'used' : s.state === 'not_started' ? 'pending' : s.state} /> },
    ...(isOwner
      ? [
          {
            key: 'actions',
            header: 'Actions',
            actions: true,
            align: 'right' as const,
            cell: (s: ScopeView) =>
              s.state === 'revoked' || s.state === 'expired' ? null : (
                <ConfirmButton
                  action={revokeScopeAction.bind(null, s.id)}
                  title="Withdraw this permission?"
                  body="The next run of this action waits for you again."
                  confirmLabel="Withdraw"
                  confirmVariant="danger"
                  size="sm"
                  variant="secondary"
                >
                  Withdraw
                </ConfirmButton>
              ),
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeader
        back={{ href: '/app/settings', label: 'Settings' }}
        title="Permissions"
        description="What the studio may do on its own, what always waits for you, and what you have automated. Permissions, money and delivery are decided by code; the model only proposes."
      />
      <div className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          {PERMISSION_TIERS.map((tier) => (
            <Card key={tier.key} title={tier.title} tone={tier.key === 'stop' ? 'mist' : 'plain'}>
              <p className="text-[0.9375rem] leading-6 text-slate">{tier.body}</p>
              <ul className="mt-3 list-disc space-y-1 pl-5 text-[0.9375rem] leading-6 text-ink">
                {tier.items.map((item) => (
                  <li key={item.label}>{item.label}</li>
                ))}
              </ul>
            </Card>
          ))}
        </div>

        <Card title="Automation scopes" padded={false}>
          <DataTable caption="Automation scopes" columns={columns} rows={scopes} rowKey={(s) => s.id} empty="Nothing is automated. Every publish, schedule and render waits for you." />
        </Card>

        {isOwner ? (
          <Card title="Automate one action" eyebrow="After a successful pilot">
            {accounts.length === 0 ? (
              <Callout tone="info" title="No named account yet" className="mb-4">
                Publishing and scheduling scopes name one connected social account. Renders need no account.
              </Callout>
            ) : null}
            <ActionForm action={grantScopeAction} successMessage="Scope granted." resetOnSuccess className="space-y-4" aria-label="Grant an automation scope">
              <div className="grid gap-4 sm:grid-cols-2">
                <Select
                  name="action"
                  label="Action"
                  defaultValue="render.create"
                  options={(['publication.publish', 'publication.schedule', 'render.create'] as const).map((a) => ({ value: a, label: ACTION_LABEL[a] ?? a }))}
                />
                <Select
                  name="connectedAccountId"
                  label="Named account"
                  placeholder={accounts.length ? 'Choose an account' : 'No account (renders only)'}
                  options={accounts.map((a) => ({ value: a.id, label: `${a.label}${a.status !== 'connected' ? ` (${a.status})` : ''}` }))}
                  optional
                  hint="Required for publishing and scheduling."
                />
              </div>
              <fieldset>
                <legend className="mb-1 font-semibold text-ink">Days</legend>
                <div className="flex flex-wrap gap-x-4">
                  {DAY_LABELS.map((label, day) => (
                    <Checkbox key={label} name="days[]" value={String(day)} label={label} defaultChecked={day >= 1 && day <= 5} />
                  ))}
                </div>
              </fieldset>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                <Select name="startHour" label="From" defaultValue="8" options={HOURS.slice(0, 24)} />
                <Select name="endHour" label="Until" defaultValue="20" options={HOURS.slice(1)} />
                <MoneyField name="maxCost" label="Maximum cost" currency={currency} defaultMinor={0} hint="In total, for the whole scope." />
                <TextField name="maxActions" label="Maximum actions" type="number" inputMode="numeric" min={1} max={1000} defaultValue="3" />
                <TextField name="validDays" label="Valid for (days)" type="number" inputMode="numeric" min={1} max={365} defaultValue="14" />
              </div>
              <p className="text-sm text-slate">Hours are in {timeZone}. Each run is checked again at execution; a withdrawn or expired scope, or a disconnected account, stops it.</p>
              <SubmitButton icon="shield" pendingLabel="Granting…">
                Grant scope
              </SubmitButton>
            </ActionForm>
          </Card>
        ) : (
          <Callout tone="info" title="Only an owner can automate actions">
            Ask an owner of this workspace to grant or withdraw a scope.
          </Callout>
        )}
      </div>
    </>
  );
}
