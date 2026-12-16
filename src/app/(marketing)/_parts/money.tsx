import type { ReactNode } from 'react';
import { cx } from '@/ui';
import { Band, Lede } from './chapter';
import { COMPARISON_FIGURES, PILOT_FIGURES, amountOf, type PresenterFigures } from './figures';
import { CtaPair } from './hero';
import { ChapterHead, Icon, Lines, SampleTag, nbsp } from './ui';

const p = PILOT_FIGURES;
const c = COMPARISON_FIGURES;

const CARD = 'min-w-0 rounded-3xl border border-(--lp-ink-line) bg-(--lp-ink-card) p-5 sm:p-7 min-[900px]:p-9 forced-colors:border-[CanvasText]';
const EYEBROW = 'font-mono text-xs font-medium uppercase leading-[1.4] tracking-[0.08em] text-mint';
const BIG_H3 = 'text-balance font-display text-[clamp(1.625rem,1.25rem+1.3vw,2.375rem)] font-bold leading-[1.08] tracking-[-0.03em] text-white';
const NOTE = 'text-sm leading-[1.55] text-(--lp-on-ink-muted)';
const CELL = 'border-b border-(--lp-ink-line) py-2.5 align-baseline';
const NUM = 'whitespace-nowrap pl-3 text-right font-sans text-[0.9375rem] font-medium tabular-nums text-white';

function CardHead({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">{children}</div>;
}

/* ── Card A: the month ── */

function PilotCard() {
  const ledger = [
    { label: 'Sales', detail: `${p.paidOrders} × ${p.price}`, value: p.ledger.sales },
    { label: 'Refund', detail: `${p.fullRefunds} full`, value: p.ledger.refund },
    { label: 'Processing fees', detail: null, value: p.ledger.fees },
    { label: 'Production', detail: `${p.clips} clips × ${p.clipCost}`, value: p.ledger.production },
    { label: 'Shared tools', detail: null, value: p.ledger.sharedTools },
  ];
  return (
    <div role="group" aria-labelledby="pilot-title" data-sample-scope="" className={CARD}>
      <CardHead>
        <h3 id="pilot-title" className="font-display text-[1.0625rem] font-semibold leading-[1.35] text-white">
          Monday Map pilot, {nbsp(p.period)}
        </h3>
        <SampleTag />
      </CardHead>
      <div className="grid gap-x-12 gap-y-2 min-[900px]:grid-cols-2 min-[900px]:items-start">
        <div>
          <p className="mt-[22px] flex flex-col gap-2">
            <span className="font-sans text-[clamp(3.25rem,2rem+5vw,6.5rem)] font-semibold leading-[0.95] tracking-[-0.03em] text-mint proportional-nums">
              {p.afterListedCosts}
            </span>
            <span className="text-base text-(--lp-on-ink-muted)">after listed costs</span>
          </p>
          <dl className="mt-[22px] grid grid-cols-3 gap-2">
            {[
              { label: 'Paid orders', value: p.paidOrders, sub: null },
              { label: 'Full refund', value: p.fullRefunds, sub: null },
              { label: 'Orders linked', value: p.linkedShare, sub: `(${nbsp(p.linkedOf)})` },
            ].map((tile) => (
              <div key={tile.label} className="flex min-w-0 flex-col-reverse justify-end gap-1.5 rounded-[14px] border border-(--lp-ink-line) bg-white/2 px-2.5 pb-3.5 pt-3 forced-colors:border-[CanvasText]">
                <dt className="font-mono text-[0.6875rem] font-medium uppercase leading-[1.35] tracking-[0.06em] text-(--lp-on-ink-muted)">
                  {tile.label}
                  {tile.sub ? <span className="mt-0.5 block normal-case tracking-normal">{tile.sub}</span> : null}
                </dt>
                <dd className="font-sans text-[clamp(1.5rem,1rem+2.2vw,2rem)] font-semibold leading-none tracking-[-0.02em] text-white proportional-nums">{tile.value}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div>
          <table className="mt-[22px] w-full border-collapse min-[900px]:mt-[26px]">
            <caption className="sr-only">Ledger for {p.period}</caption>
            <tbody>
              {ledger.map((line) => (
                <tr key={line.label}>
                  <th scope="row" className={cx(CELL, 'text-left font-sans text-[0.9375rem] font-medium leading-[1.4] text-(--lp-on-ink)')}>
                    {line.label}
                    {line.detail ? <span className="ml-1.5 inline-block text-[0.8125rem] font-normal tabular-nums text-(--lp-on-ink-muted)">{line.detail}</span> : null}
                  </th>
                  <td className={cx(CELL, NUM)}>{line.value}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" className="border-t-2 border-mint pt-3 text-left font-sans text-[0.9375rem] font-semibold text-mint">
                  After listed costs
                </th>
                <td className="whitespace-nowrap border-t-2 border-mint pl-3 pt-3 text-right font-sans text-lg font-semibold tabular-nums text-mint">{p.afterListedCosts}</td>
              </tr>
            </tfoot>
          </table>
          <p className={cx('mt-[18px]', NOTE)}>Before taxes, labor and other unlisted costs.</p>
        </div>
      </div>
    </div>
  );
}

/* ── Card B: two videos ── */

function FunnelTable({ className }: { className?: string }) {
  const rows = [
    { label: 'Views', tour: p.tour.views, worked: p.worked.views },
    { label: 'Clicks', tour: p.tour.clicks, worked: p.worked.clicks },
    { label: 'Sessions', tour: p.tour.sessions, worked: p.worked.sessions },
    { label: 'Checkout starts', tour: p.tour.starts, worked: p.worked.starts },
    { label: 'Paid orders', tour: p.tour.paid, worked: p.worked.paid },
    { label: 'Refunds', tour: p.tour.refunds, worked: p.worked.refunds },
  ];
  const head = 'pb-2.5 pl-3 text-right align-bottom font-display text-sm font-semibold leading-[1.3] text-white';
  return (
    <table className={cx('w-full border-collapse', className)}>
      <caption className="sr-only">Every step per video, {p.period}</caption>
      <thead>
        <tr className="border-b border-(--lp-ink-line)">
          <td />
          <th scope="col" className={head}>
            Product tour <span className="mt-0.5 block font-mono text-xs font-normal text-(--lp-on-ink-muted)">{p.tour.code}</span>
          </th>
          <th scope="col" className={head}>
            Worked example <span className="mt-0.5 block font-mono text-xs font-normal text-(--lp-on-ink-muted)">{p.worked.code}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th scope="row" className={cx(CELL, 'text-left font-sans text-sm font-medium text-(--lp-on-ink)')}>
              {row.label}
            </th>
            <td className={cx(CELL, NUM)}>{row.tour}</td>
            <td className={cx(CELL, NUM)}>{row.worked}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row" className="border-t-2 border-mint pt-3 text-left font-sans text-sm font-semibold text-white">
            Earned
          </th>
          <td className="whitespace-nowrap border-t-2 border-mint pl-3 pt-3 text-right font-sans text-xl font-semibold tabular-nums tracking-[-0.01em] text-white">{p.tour.earned}</td>
          <td className="whitespace-nowrap border-t-2 border-mint pl-3 pt-3 text-right font-sans text-xl font-semibold tabular-nums tracking-[-0.01em] text-mint">{p.worked.earned}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function Approach({ name, code, views, paid, earned, lead }: { name: string; code: string; views: string; paid: string; earned: string; lead?: boolean }) {
  return (
    <div
      className={cx(
        'grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 rounded-xl border px-3.5 py-3 forced-colors:border-[CanvasText]',
        lead ? 'border-mint/45 bg-mint/8' : 'border-(--lp-ink-line) bg-white/2',
      )}
    >
      <p className="font-sans font-semibold text-white">
        {name} <span className="ml-1 font-mono text-xs font-normal text-lavender">{code}</span>
      </p>
      <p className={cx('text-right font-sans text-xl font-semibold tracking-[-0.01em] proportional-nums', lead ? 'text-mint' : 'text-white')}>{earned}</p>
      <p className="text-[0.8125rem] text-(--lp-on-ink-muted)">
        {views} views · {paid} paid
      </p>
      <p className="text-right text-[0.8125rem] text-(--lp-on-ink-muted)">after costs</p>
    </div>
  );
}

function ApproachCard() {
  return (
    <div role="group" aria-labelledby="approach-title" data-sample-scope="" className={CARD}>
      <CardHead>
        <p className={EYEBROW}>Two videos, one month, every step counted</p>
        <SampleTag />
      </CardHead>
      <div className="grid gap-x-12 min-[900px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] min-[900px]:items-start">
        <div>
          <h3 id="approach-title" className={cx('mt-[18px]', BIG_H3)}>
            <Lines lines={['Fewer views.', 'More money.']} />
          </h3>
          <p className="mt-3 text-base leading-[1.55] text-(--lp-on-ink)">
            The product tour drew more views. The worked example turned more visits into paid orders and earned more after costs, so the
            studio proposes another worked example next.
          </p>
          <div className="mt-5 grid gap-2">
            <Approach name="Product tour" code={p.tour.code} views={p.tour.views} paid={p.tour.paid} earned={p.tour.earned} />
            <Approach name="Worked example" code={p.worked.code} views={p.worked.views} paid={p.worked.paid} earned={p.worked.earned} lead />
          </div>
          <details className="group mt-4 min-[900px]:hidden">
            <summary className="-mx-2 inline-flex min-h-11 items-center gap-2 rounded-lg px-2 font-semibold text-white">
              <Icon name="chevron" className="size-4 text-mint transition-[rotate] duration-200 group-open:rotate-90" />
              Show every step
            </summary>
            <FunnelTable className="mt-2" />
          </details>
          <p className={cx('mt-[18px]', NOTE)}>
            Earned after fees, refunds and production, before shared costs. Conversion per tracked session: {p.tour.conversion} for the
            tour, {p.worked.conversion} for the worked example. The platform chose who saw each video, so the studio treats the comparison
            as directional. Two orders with no known source added {p.unlinkedAmount} and stay in the total.
          </p>
        </div>
        <FunnelTable className="mt-[18px] hidden min-[900px]:table" />
      </div>
    </div>
  );
}

/* ── Card C: three presenters ── */

type Measure = 'views' | 'production' | 'left';

function SmallMultiple({ title, sub, measure, className }: { title: string; sub: string; measure: Measure; className?: string }) {
  const values = c.presenters.map((presenter) => amountOf(presenter[measure]));
  const max = Math.max(...values);
  return (
    <div className={cx('min-w-0', className)}>
      <p className="font-sans text-sm font-semibold text-white">
        {title}
        <span className="block text-xs font-normal text-(--lp-on-ink-muted)">{sub}</span>
      </p>
      <div className="mt-3 grid gap-3">
        {c.presenters.map((presenter: PresenterFigures, index) => {
          const focus = presenter.name === 'Motivator';
          return (
            <div key={presenter.name} className="grid gap-1.5">
              <p className="flex items-baseline justify-between gap-2 text-[0.8125rem]">
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-semibold text-white">
                  {presenter.name}
                  {focus && measure === 'views' ? (
                    <span className="rounded-md border border-mint/55 px-1.5 font-mono text-[0.625rem] font-medium uppercase leading-[1.6] tracking-[0.06em] text-white">
                      Most views, least earned
                    </span>
                  ) : null}
                </span>
                <span className="whitespace-nowrap font-sans font-medium tabular-nums text-white">{presenter[measure]}</span>
              </p>
              <span className="block h-3 rounded-r bg-white/6">
                <span
                  className={cx('block h-full rounded-r forced-colors:[forced-color-adjust:none]', focus ? 'bg-mint' : 'bg-(--lp-deemph)')}
                  style={{ width: `${((values[index] ?? 0) / max) * 100}%` }}
                />
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The table view's columns after the presenter's name. */
const TABLE_COLUMNS = [
  ['Views', 'views'],
  ['Clicks', 'clicks'],
  ['Orders', 'orders'],
  ['Production', 'production'],
  ['Left after production', 'left'],
] as const satisfies readonly (readonly [string, keyof PresenterFigures])[];

function ComparisonCard() {
  return (
    <div role="group" aria-labelledby="compare-title" data-sample-scope="" className={CARD}>
      <CardHead>
        <p className={EYEBROW}>Presenter comparison, sample workspace</p>
        <SampleTag />
      </CardHead>
      <h3 id="compare-title" className={cx('mt-[18px] max-w-[22ch]', BIG_H3)}>
        The presenter with the most views earned the&nbsp;least.
      </h3>
      <p className="mt-3 max-w-[40em] text-base leading-[1.55] text-(--lp-on-ink)">
        Three fictional AI presenters sold the same {p.price} planner with the same worked example in {c.period}.
      </p>
      <div aria-hidden="true" className="mt-6 grid gap-6 border-t border-(--lp-ink-line) pt-6 min-[900px]:grid-cols-3">
        <SmallMultiple title="Views" sub="on the platforms" measure="views" />
        <SmallMultiple title="Production cost" sub="of their videos" measure="production" className="hidden sm:block" />
        <SmallMultiple title="Left after production" sub="sales minus fees and production" measure="left" />
      </div>
      <p className="mt-6 flex items-start gap-2.5 rounded-xl border border-(--lp-ink-line) px-3.5 py-3 text-sm leading-[1.55] text-(--lp-on-ink)">
        <Icon name="info" className="mt-[0.15em] size-[1.15em] text-lavender" />
        <span>
          {c.feePerOrder} fee per paid order, no refunds, every order linked. Contribution excludes fixed costs and labor. Relatable Friend
          leads Expert by <b className="font-semibold text-white">{c.gap}</b>, a gap narrow enough that the studio calls for another
          comparison.
        </span>
      </p>
      <details className="group mt-4">
        <summary className="-mx-2 inline-flex min-h-11 items-center gap-2 rounded-lg px-2 font-semibold text-white">
          <Icon name="chevron" className="size-4 text-mint transition-[rotate] duration-200 group-open:rotate-90" />
          View as a table
        </summary>
        <ul aria-label={`Presenter comparison, ${c.period}`} className="mt-2 grid gap-2.5 sm:hidden">
          {c.presenters.map((presenter) => (
            <li key={presenter.name} className="rounded-xl border border-(--lp-ink-line) px-3.5 pb-2 pt-3 forced-colors:border-[CanvasText]">
              <p className="font-sans text-[0.9375rem] font-semibold text-white">{presenter.name}</p>
              <dl className="mt-1.5">
                {TABLE_COLUMNS.map(([label, key]) => (
                  <div key={key} className="flex items-baseline justify-between gap-3 border-t border-(--lp-ink-line) py-1.5 text-sm">
                    <dt className="text-(--lp-on-ink-muted)">{label}</dt>
                    <dd className="whitespace-nowrap font-sans font-medium tabular-nums text-white">{presenter[key]}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
        <table className="mt-2 hidden w-full border-collapse sm:table">
          <caption className="sr-only">Presenter comparison, {c.period}</caption>
          <thead>
            <tr className="border-b border-(--lp-ink-line)">
              {['Presenter', ...TABLE_COLUMNS.map(([label]) => label)].map((label, index) => (
                <th
                  key={label}
                  scope="col"
                  className={cx('pb-2 align-bottom font-display text-[0.8125rem] font-semibold text-white', index === 0 ? 'text-left' : 'pl-3 text-right')}
                >
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {c.presenters.map((presenter) => (
              <tr key={presenter.name}>
                <th scope="row" className={cx(CELL, 'text-left font-sans text-sm font-medium text-(--lp-on-ink)')}>
                  {presenter.name}
                </th>
                {TABLE_COLUMNS.map(([, key]) => (
                  <td key={key} className={cx(CELL, NUM, 'text-sm')}>
                    {presenter[key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** Chapter 06: what each sale earned, on ink. */
export function ChapterMoney({ signupOpen }: { signupOpen: boolean }) {
  return (
    <Band id="chapter-6" labelledBy="ch6-title" tone="ink">
      {/* The lede sits under the head at every width, as in chapters 01 to 05: beside it the two sentences would break into four lines. */}
      <div className="grid gap-7 min-[1000px]:gap-y-10">
        <ChapterHead n={6} kicker="The money" title={<Lines lines={['See what each sale earned.', 'Not just what got views.']} />} id="ch6-title" dark />
        <Lede dark>
          Revenue is counted after fees and refunds, with the production cost of every video and every presenter. Paid work is reserved
          against your monthly budget before it starts.
        </Lede>
      </div>
      <div className="mt-11 grid gap-5">
        <PilotCard />
        <ApproachCard />
        <ComparisonCard />
      </div>
      {signupOpen ? (
        <div className="mt-10 grid items-center gap-x-8 gap-y-4 border-t border-(--lp-ink-line) pt-8 min-[900px]:grid-cols-[minmax(0,1fr)_auto]">
          <p className="text-balance font-display text-[clamp(1.375rem,1.1rem+0.9vw,1.875rem)] font-semibold leading-[1.2] tracking-[-0.02em] text-white">
            Run your own product through the same six chapters.
          </p>
          <CtaPair signupOpen dark />
        </div>
      ) : null}
    </Band>
  );
}
