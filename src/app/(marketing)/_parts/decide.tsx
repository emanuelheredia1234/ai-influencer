import { Chip, cx } from '@/ui';
import { Band } from './chapter';
import { PILOT_FIGURES, QUEUE_ITEMS, amountOf } from './figures';
import type { IconName } from './sprite';
import { FakeButton, Icon, Lines, Panel, PanelBar, SampleTag, SectionHead, Vignette } from './ui';

const p = PILOT_FIGURES;

const CONTROLS: readonly { icon: IconName; title: string; text: string }[] = [
  { icon: 'check', title: 'Your offer and claims', text: 'Claims, prices and new products wait for your approval before any copy uses them.' },
  { icon: 'send', title: 'Public release', text: 'One approval, one exact version. Edit the post and the approval expires.' },
  {
    icon: 'coins',
    title: 'New spending',
    text: 'Set a monthly cap. Paid work reserves its cost before it starts, and work that would go over the cap is held.',
  },
  {
    icon: 'preview',
    title: 'Preview first',
    text: '“Build campaign preview” drafts the offer, proposes a presenter and drafts a product tour and a worked example. It never publishes, changes a price or starts a render.',
  },
  { icon: 'users', title: 'Your team', text: 'Owners decide and approve, editors draft and edit, viewers read.' },
];

function QueueTile({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className={cx('flex min-w-0 flex-col-reverse justify-end gap-1.5 rounded-xl border border-line bg-mist px-3 pb-3 pt-2.5 forced-colors:border-[CanvasText]', className)}>
      <dt className="font-mono text-[0.6875rem] font-medium uppercase leading-[1.35] tracking-[0.05em] text-slate">{label}</dt>
      <dd className="whitespace-nowrap font-sans text-[clamp(1.375rem,1.2rem+0.5vw,1.625rem)] font-semibold leading-none tracking-[-0.02em] text-ink proportional-nums">{value}</dd>
    </div>
  );
}

/** "You decide": what stays with the owner, the owner's queue and the monthly budget. */
export function YouDecide() {
  const budget = [
    { key: 'tools', label: 'Shared tools', value: p.budget.sharedTools, bar: 'bg-ink text-white rounded-l-lg', swatch: 'bg-ink' },
    { key: 'clips', label: `${p.clips} finished clips at ${p.clipCost}`, value: p.budget.clipsSpend, bar: 'bg-violet text-white', swatch: 'bg-violet' },
    {
      key: 'free',
      label: 'Uncommitted',
      value: p.budget.uncommitted,
      bar: 'bg-(--lp-lav-tint) text-ink rounded-r-lg shadow-[inset_0_0_0_1px_#c9c1f7]',
      swatch: 'bg-(--lp-lav-tint) shadow-[inset_0_0_0_1px_#b7aef0]',
    },
  ] as const;
  const cap = amountOf(p.budget.cap);
  return (
    <Band id="control" labelledBy="control-title" tone="mist">
      <div className="grid gap-x-16 gap-y-4 min-[1000px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] min-[1000px]:items-end">
        <SectionHead kicker="You decide" title={<Lines lines={['The studio drafts.', 'You decide.']} />} id="control-title" />
        <p className="max-w-[36em] text-[clamp(1.0625rem,1rem+0.35vw,1.25rem)] leading-[1.55] text-slate">
          You stay in control of the offer, public release and any new spending. The studio does the legwork and tells you what needs you
          today.
        </p>
      </div>

      <div className="mt-10 grid gap-7 min-[1000px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] min-[1000px]:items-start min-[1000px]:gap-x-16">
        <ul className="divide-y divide-(--lp-line-strong) border-y border-(--lp-line-strong)">
          {CONTROLS.map((control) => (
            <li key={control.title} className="grid grid-cols-[40px_minmax(0,1fr)] gap-x-3.5 py-4">
              <span aria-hidden="true" className="row-span-2 grid size-10 place-items-center rounded-xl bg-wash text-violet">
                <Icon name={control.icon} className="size-5" />
              </span>
              <h3 className="self-center font-display text-[1.0625rem] font-semibold leading-[1.3] tracking-[-0.01em] text-ink">{control.title}</h3>
              <p className="col-start-2 mt-1 text-[0.9375rem] leading-[1.55] text-slate">{control.text}</p>
            </li>
          ))}
        </ul>

        <div className="grid min-w-0 gap-5">
          <Vignette caption="Illustration of the owner’s queue in the sample workspace.">
            <Panel sample>
              <PanelBar title="What needs attention today?">
                <SampleTag />
              </PanelBar>
              <dl className="grid grid-cols-2 gap-2 min-[420px]:grid-cols-3">
                <QueueTile label="Paid orders linked" value={p.queue.linked} className="col-span-2 min-[420px]:col-span-1" />
                <QueueTile label="Unused budget" value={p.queue.unusedBudget} />
                <QueueTile label="Offers on hold" value={p.queue.offersOnHold} />
              </dl>
              <ul className="mt-3">
                {QUEUE_ITEMS.map((item) => (
                  <li
                    key={item.title}
                    className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-b border-line py-3 last:border-b-0 last:pb-0.5 sm:py-3.5 min-[560px]:grid-cols-[auto_minmax(0,1fr)_auto] min-[560px]:items-start"
                  >
                    <Chip tone={item.tone} className="mt-0.5 min-w-[68px] justify-center self-start">
                      {item.chip}
                    </Chip>
                    <div className="min-w-0 max-sm:self-center">
                      <p className="font-display text-base font-semibold leading-[1.35]">{item.title}</p>
                      <p className="mt-[3px] text-sm leading-normal text-slate max-sm:hidden">{item.body}</p>
                    </div>
                    <FakeButton look="action" size="sm" className="col-start-2 justify-self-start max-sm:hidden min-[560px]:col-start-3">
                      {item.action}
                    </FakeButton>
                  </li>
                ))}
              </ul>
              <p className="mt-4 flex items-start gap-2 border-t border-line pt-3.5 text-sm leading-normal text-slate">
                <Icon name="calendar" className="mt-[0.1em] text-violet" />
                Plus a weekly review: one proposed test, its cost and the evidence behind it.
              </p>
            </Panel>
          </Vignette>

          <Vignette caption="Illustration of the monthly budget in the sample workspace.">
            <Panel sample>
              <PanelBar title={`December budget · ${p.budget.cap} cap`}>
                <SampleTag />
              </PanelBar>
              <div
                role="img"
                aria-label={`${p.budget.cap} monthly cap: ${p.budget.sharedTools} of shared tools, ${p.budget.clipsSpend} for ${p.clips} finished clips at ${p.clipCost}, ${p.budget.uncommitted} uncommitted.`}
                className="flex h-7 gap-0.5"
              >
                {budget.map((segment) => (
                  <span
                    key={segment.key}
                    className={cx('flex min-w-0 items-center rounded px-2.5 font-sans text-sm font-semibold leading-none tabular-nums forced-colors:[forced-color-adjust:none]', segment.bar)}
                    style={{ width: `${(amountOf(segment.value) / cap) * 100}%` }}
                  >
                    {segment.value}
                  </span>
                ))}
              </div>
              <ul aria-hidden="true" className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[0.8125rem] text-slate">
                {budget.map((segment) => (
                  <li key={segment.key} className="inline-flex items-center gap-[7px]">
                    <i className={cx('inline-block size-3 flex-none rounded-[3px]', segment.swatch)} />
                    {segment.label}
                  </li>
                ))}
              </ul>
            </Panel>
          </Vignette>
        </div>
      </div>
    </Band>
  );
}
