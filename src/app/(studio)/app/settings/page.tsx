import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney } from '@/lib/money';
import { getSettings, resolvePresenterVideoSettings } from '@/server/core';
import { PAUSE_KEEPS, PAUSE_STOPS, pauseOverview, RETENTION_LABELS, retentionCoverage } from '@/server/operations';
import {
  ActionForm,
  Callout,
  Card,
  Checkbox,
  ConfirmButton,
  Icon,
  KeyValueRows,
  MoneyField,
  PageHeader,
  Select,
  SubmitButton,
  TextArea,
  TextField,
  Timestamp,
  type IconName,
} from '@/ui';
import { pauseAction, resumeAction, savePresenterVideoSettingsAction, saveSettingsAction } from './actions';

export const metadata: Metadata = { title: 'Settings' };

const SECTIONS: { href: string; title: string; body: string; icon: IconName }[] = [
  { href: '/app/settings/members', title: 'Members', body: 'People with access, their roles, and pending invitations.', icon: 'user' },
  { href: '/app/settings/connections', title: 'Connections', body: 'Providers, and whether each one is live, on test credentials or simulated.', icon: 'link' },
  { href: '/app/settings/permissions', title: 'Permissions', body: 'What the studio does alone, what waits for you, what you automated, and when it always stops.', icon: 'shield' },
];

const TIMEZONES = ['America/Denver', 'America/Los_Angeles', 'America/Chicago', 'America/New_York', 'America/Phoenix', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney', 'UTC'];

/** Workspace settings, pause control and the other settings sections (REQUIREMENTS W3, O8, I3). */
export default async function SettingsPage() {
  const ctx = await getPageCtx();
  const isOwner = ctx.actor.role === 'owner';
  const settings = await getSettings(ctx);
  const coverage = new Map(retentionCoverage().map((c) => [c.rule, c]));
  const enforcement = (key: keyof typeof RETENTION_LABELS): string => {
    const c = coverage.get(key);
    if (!c || c.enforcedBy === 'not_enforced') return 'Not enforced yet: nothing deletes these records automatically.';
    return c.enforcedBy === 'sweep' ? 'Deleted by the daily sweep after this period.' : 'Deleted after this period by the records’ own clean-up.';
  };
  const unenforced = (Object.keys(RETENTION_LABELS) as (keyof typeof RETENTION_LABELS)[]).filter((k) => coverage.get(k)?.enforcedBy === 'not_enforced');
  const pause = await pauseOverview(ctx);
  const timeZone = settings.timezone;
  const currency = settings.currency;
  const zones = TIMEZONES.includes(timeZone) ? TIMEZONES : [timeZone, ...TIMEZONES];
  const presenterVideo = resolvePresenterVideoSettings(settings);

  return (
    <>
      <PageHeader eyebrow="Workspace" title="Settings" description="Who has access, what is connected, what the studio may do on its own, and the workspace defaults." />
      <div className="space-y-4">
        <ul className="grid gap-3 sm:grid-cols-3">
          {SECTIONS.map((section) => (
            <li key={section.href}>
              <Link href={section.href} className="flex h-full min-h-11 items-start gap-3 rounded-xl border border-line bg-white p-4 hover:border-violet">
                <span className="flex size-10 flex-none items-center justify-center rounded-lg bg-wash text-violet">
                  <Icon name={section.icon} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-display text-lg font-semibold leading-6 text-ink">{section.title}</span>
                  <span className="mt-0.5 block text-[0.9375rem] leading-6 text-slate">{section.body}</span>
                </span>
                <Icon name="chevronRight" className="mt-1 text-slate" />
              </Link>
            </li>
          ))}
        </ul>

        <Card id="pause" eyebrow="Pause control" title={pause.pausedAt ? 'Marketing work is paused' : 'Marketing work is running'}>
          <div className="space-y-4">
            {pause.pausedAt ? (
              <Callout tone="held" title={pause.reason ?? 'Paused'}>
                Paused <Timestamp at={pause.pausedAt} timeZone={timeZone} />. Cancelled jobs stay cancelled after you resume; start them again deliberately.
              </Callout>
            ) : (
              <p className="text-[0.9375rem] leading-6 text-slate">
                {pause.queuedMarketing} marketing {pause.queuedMarketing === 1 ? 'job is' : 'jobs are'} queued and {pause.runningMarketing} running now.
              </p>
            )}
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <h3 className="mb-2 font-semibold text-ink">A pause stops</h3>
                <ul className="list-disc space-y-1 pl-5 text-[0.9375rem] leading-6 text-slate">
                  {PAUSE_STOPS.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="mb-2 font-semibold text-ink">These keep running</h3>
                <ul className="list-disc space-y-1 pl-5 text-[0.9375rem] leading-6 text-slate">
                  {PAUSE_KEEPS.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              </div>
            </div>
            {isOwner ? (
              pause.pausedAt ? (
                <ConfirmButton action={resumeAction} title="Resume marketing work?" body="New marketing work can start again. Previews and jobs that were cancelled stay cancelled until you start them." confirmLabel="Resume work" icon="check">
                  Resume marketing work
                </ConfirmButton>
              ) : (
                <ActionForm action={pauseAction} successMessage="Marketing work is paused." className="flex flex-col gap-3 sm:flex-row sm:items-end" aria-label="Pause marketing work">
                  <TextField name="reason" label="Reason" optional maxLength={200} className="sm:flex-1" hint="Shown in the queue and the activity log." />
                  <div>
                    <SubmitButton icon="pause" variant="danger" pendingLabel="Pausing…">
                      Pause marketing work
                    </SubmitButton>
                  </div>
                </ActionForm>
              )
            ) : (
              <p className="text-sm text-slate">Only an owner can pause or resume.</p>
            )}
          </div>
        </Card>

        <Card eyebrow="Workspace" title={ctx.workspace.name}>
          {isOwner ? (
            <ActionForm action={saveSettingsAction} successMessage="Settings saved." className="space-y-6" aria-label="Workspace settings">
              <fieldset className="grid gap-4 sm:grid-cols-2">
                <legend className="mb-2 font-semibold text-ink">Money and time</legend>
                <TextField name="currency" label="Currency" defaultValue={currency} maxLength={3} autoCapitalize="characters" hint="Three letters, like USD. Reports never mix currencies." required />
                <Select name="timezone" label="Time zone" defaultValue={timeZone} options={zones.map((z) => ({ value: z, label: z }))} hint="Months and dates are read in this zone." />
                <MoneyField name="assumedFee" label="Assumed fee per paid order" currency={currency} defaultMinor={settings.assumedFeeMinorPerOrder} hint="Labeled modeled until the provider reports the real fee." />
                <MoneyField name="assumedClipCost" label="Cost per finished clip" currency={currency} defaultMinor={settings.assumedClipCostMinor} hint="Reserved before each render starts." />
                <TextField name="downloadLinkTtlMinutes" label="Download link lifetime (minutes)" type="number" inputMode="numeric" min={5} max={10080} defaultValue={String(settings.downloadLinkTtlMinutes)} />
                <Checkbox name="noAds" label="No paid ads (organic posts only)" defaultChecked={settings.noAds} />
              </fieldset>
              <fieldset className="grid gap-4 sm:grid-cols-2">
                <legend className="mb-2 font-semibold text-ink">Consent and attribution</legend>
                <Select
                  name="consentMode"
                  label="Optional tracking"
                  defaultValue={settings.consentMode}
                  options={[
                    { value: 'opt_out', label: 'On until the visitor declines' },
                    { value: 'opt_in', label: 'Off until the visitor agrees' },
                  ]}
                  hint="Checkout and delivery work either way."
                />
                <TextField
                  name="attributionWindowDays"
                  label="Attribution window (days)"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={90}
                  defaultValue={String(settings.attributionWindowDays)}
                  hint={`Rule ${settings.attributionRuleVersion}: the last eligible tracked click within the window gets the order.`}
                />
              </fieldset>
              <fieldset className="grid gap-4 sm:grid-cols-2">
                <legend className="mb-2 font-semibold text-ink">Retention (days)</legend>
                {(Object.keys(RETENTION_LABELS) as (keyof typeof RETENTION_LABELS)[]).map((key) => (
                  <TextField
                    key={key}
                    name={key}
                    label={RETENTION_LABELS[key]}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={3650}
                    defaultValue={String(settings.retention[key])}
                    hint={enforcement(key)}
                  />
                ))}
                <p className="text-sm text-slate sm:col-span-2">
                  A daily sweep removes expired sign-in sessions and invitations, withdraws expired rights, and deletes page events, link clicks, visitor sessions and old simulator records after their period.
                  {unenforced.length > 0 ? ` Not enforced yet: ${unenforced.map((k) => RETENTION_LABELS[k].toLowerCase()).join(', ')}.` : ''}
                </p>
              </fieldset>
              <fieldset className="grid gap-4 sm:grid-cols-2">
                <legend className="mb-2 font-semibold text-ink">Disclosure</legend>
                <TextField name="adLabelTemplate" label="Ad label" defaultValue={settings.disclosure.adLabelTemplate} maxLength={80} hint="Must contain {product}, e.g. “Ad for {product}”." required />
                <TextField name="aiPresenterLabel" label="AI presenter label" defaultValue={settings.disclosure.aiPresenterLabel} maxLength={80} required />
              </fieldset>
              <TextArea
                name="allowedImportHosts"
                label="Approved hosts for page imports"
                optional
                rows={2}
                defaultValue={settings.allowedImportHosts.join('\n')}
                hint="One per line. Empty allows any public host (private addresses are always refused)."
              />
              <SubmitButton pendingLabel="Saving…">Save settings</SubmitButton>
            </ActionForm>
          ) : (
            <KeyValueRows
              rows={[
                { label: 'Currency', value: currency },
                { label: 'Time zone', value: timeZone },
                { label: 'Assumed fee per order', value: formatMoney(settings.assumedFeeMinorPerOrder, currency) },
                { label: 'Cost per finished clip', value: formatMoney(settings.assumedClipCostMinor, currency) },
                { label: 'Attribution window', value: `${settings.attributionWindowDays} days` },
                { label: 'Ad label', value: settings.disclosure.adLabelTemplate },
                ...(Object.keys(RETENTION_LABELS) as (keyof typeof RETENTION_LABELS)[]).map((key) => ({ label: `Keep ${RETENTION_LABELS[key].toLowerCase()}`, value: `${settings.retention[key]} days${coverage.get(key)?.enforcedBy === 'not_enforced' ? ' (not enforced yet)' : ''}` })),
              ]}
            />
          )}
          <p className="mt-4 text-sm text-slate">The monthly spending limit is set per month on the Budget page.</p>
        </Card>

        <Card id="presenter-video" eyebrow="AI presenter" title="Realistic presenter clips">
          {isOwner ? (
            <ActionForm action={savePresenterVideoSettingsAction} successMessage="Presenter settings saved." aria-label="Realistic presenter settings" className="space-y-4">
              <p className="text-[0.9375rem] leading-6 text-slate">
                Clips made with your own Higgsfield or xAI key (Settings → Connections). Each one is quoted and reserved before it is sent, then settled on the bill or the quote.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <TextField
                  name="maxAttemptsPerShot"
                  label="Paid attempts per presenter shot"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={10}
                  defaultValue={String(presenterVideo.maxAttemptsPerShot)}
                  hint="After this many failed or moderated attempts, change the shot before paying for another."
                />
                <MoneyField
                  name="localRenderCost"
                  label="Cost of composing a video with generated clips"
                  currency={currency}
                  defaultMinor={presenterVideo.localRenderCostMinor}
                  hint="Composing runs here with FFmpeg; the clips carry their own bills."
                />
                {currency === 'USD' ? null : (
                  <TextField
                    name="usdRate"
                    label={`${currency} per US dollar`}
                    inputMode="decimal"
                    defaultValue={presenterVideo.usdRate === null ? '' : String(presenterVideo.usdRate)}
                    hint="The services bill in US dollars. Without a rate no presenter step can be quoted, so none starts. Reservations add 3 %."
                  />
                )}
                <Checkbox
                  name="deleteProviderCopies"
                  label="Delete the service’s copy once a result is stored here"
                  defaultChecked={presenterVideo.deleteProviderCopies}
                  hint="Higgsfield keeps request files for 7 days unless they are deleted."
                />
              </div>
              <SubmitButton pendingLabel="Saving…">Save presenter settings</SubmitButton>
            </ActionForm>
          ) : (
            <KeyValueRows
              rows={[
                { label: 'Paid attempts per shot', value: String(presenterVideo.maxAttemptsPerShot) },
                { label: 'Composing cost', value: formatMoney(presenterVideo.localRenderCostMinor, currency) },
                { label: `${currency} per US dollar`, value: presenterVideo.usdRate === null ? null : String(presenterVideo.usdRate) },
                { label: 'Delete the service’s copy', value: presenterVideo.deleteProviderCopies ? 'Yes' : 'No' },
              ]}
            />
          )}
        </Card>
      </div>
    </>
  );
}
