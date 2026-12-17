import type { ReactNode } from 'react';
import { cx } from '@/ui';
import { PILOT_FIGURES } from './figures';
import { CtaLink, Icon, SampleTag, Wrap, nbsp } from './ui';
import { HeroPhone } from './video';

const CONTENTS = [
  { href: '#chapter-1', n: '01', title: 'Meet Monday Map' },
  { href: '#chapter-2', n: '02', title: 'Every claim gets a source' },
  { href: '#chapter-3', n: '03', title: 'Nora drafts the video' },
  { href: '#chapter-4', n: '04', title: 'You approve, it goes out' },
  { href: '#chapter-5', n: '05', title: 'One click, followed' },
  { href: '#chapter-6', n: '06', title: 'What each sale earned' },
] as const;

/** Under 420 px the hero's "Sign in" is a 44 px text link under the full-width primary button, not a second big button. */
const SIGN_IN_AS_LINK =
  'max-[419px]:min-h-11 max-[419px]:border-transparent max-[419px]:bg-transparent max-[419px]:text-violet-deep max-[419px]:underline max-[419px]:decoration-lavender max-[419px]:decoration-2 max-[419px]:underline-offset-4 max-[419px]:shadow-none max-[419px]:hover:border-transparent max-[419px]:hover:decoration-violet';

/**
 * The doors. Sign-up open: "Create your studio" (primary) and "Sign in". Sign-up closed
 * (FINAL-SPEC §1): one quiet "Sign in to your studio" for members, styled as a secondary
 * button because it is not an offer to visitors. `compact` turns the hero's "Sign in" into a
 * text link on small phones, so the first screen keeps room for the product.
 */
export function CtaPair({ signupOpen, dark = false, compact = false, className }: { signupOpen: boolean; dark?: boolean; compact?: boolean; className?: string }) {
  if (!signupOpen) {
    return (
      <div className={cx('flex flex-col gap-3 min-[420px]:flex-row min-[420px]:flex-wrap', className)}>
        <CtaLink href="/login" variant={dark ? 'outline' : 'secondary'}>
          Sign in to your studio
        </CtaLink>
      </div>
    );
  }
  return (
    <div className={cx('flex flex-col gap-3 min-[420px]:flex-row min-[420px]:flex-wrap', compact && 'max-[419px]:gap-1', className)}>
      <CtaLink href="/register" variant={dark ? 'mint' : 'primary'} arrow>
        Create your studio
      </CtaLink>
      <CtaLink href="/login" variant={dark ? 'outline' : 'secondary'} className={compact ? SIGN_IN_AS_LINK : undefined}>
        Sign in
      </CtaLink>
    </div>
  );
}

export const INVITATION_LINE = 'New accounts on this studio are by invitation.';

/** A small numbered dot: the order of the trace around the phone. */
function StepNo({ n, dark }: { n: number; dark?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-grid size-[1.65em] flex-none place-items-center rounded-full font-mono text-[0.8em] font-medium leading-none',
        dark ? 'bg-mint text-ink' : 'bg-violet text-white',
      )}
    >
      {n}
    </span>
  );
}

const FLOAT = 'relative z-[3] text-[0.9375rem] sm:absolute sm:left-0 sm:w-[44cqi] sm:text-[length:2.9cqi]';
const FLOAT_SHADOW = 'shadow-[0_2px_6px_rgba(27,23,64,.08),0_24px_48px_-16px_rgba(27,23,64,.35)]';

function TraceStep({ children, paid, delay }: { children: ReactNode; paid?: boolean; delay: string }) {
  return (
    <span
      className={cx(
        'relative inline-flex items-center gap-[0.25em] rounded-full px-[0.5em] py-[0.25em] text-[0.8em] font-semibold leading-[1.3]',
        paid ? 'bg-done-tint text-done shadow-[inset_0_0_0_1px_var(--color-done-line)]' : 'bg-wash text-ink',
        'after:absolute after:-inset-[3px] after:rounded-full after:border-2 after:border-violet after:opacity-0',
        delay,
      )}
    >
      {children}
    </span>
  );
}

/** The no-keys note: shown with the doors from 640 px, after the illustration on a phone. Offered only while sign-up is open. */
const NO_KEYS_NOTE =
  'No API keys needed to start. Built-in simulators stand in for publishing, payments, the language model, email and the realistic AI presenter until you connect your own accounts.';

/** The stage's backdrop from 640 px: a rounded panel with a fine dot grid that holds the phone and the trace together. */
const STAGE_BACKDROP =
  '[background:radial-gradient(circle_at_1px_1px,rgba(79,61,184,.16)_1px,transparent_1.4px)_0_0/18px_18px,linear-gradient(160deg,rgba(255,255,255,.75),rgba(239,237,251,.9))]';

/** The first screen: what it is, for whom, the doors, and one sale traced around the phone. */
export function Hero({ signupOpen }: { signupOpen: boolean }) {
  const p = PILOT_FIGURES;
  return (
    <section id="top" aria-labelledby="hero-title" className="relative overflow-clip bg-mist pb-8 pt-6 sm:pt-10 xl:pb-14 xl:pt-[72px]">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-[30%] top-[22%] aspect-square w-[120%] bg-[radial-gradient(closest-side_at_50%_50%,rgba(184,172,246,.55),rgba(184,172,246,0)_72%),radial-gradient(closest-side_at_72%_66%,rgba(166,240,207,.45),rgba(166,240,207,0)_60%)] lg:-right-[12%] lg:-top-[8%] lg:w-[62%]"
      />
      <Wrap className="relative">
        <div className="grid gap-9 sm:gap-11 lg:grid-cols-2 lg:items-center lg:gap-10 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] xl:gap-14">
          <div className="min-w-0 sm:max-lg:text-center">
            <p className="flex items-start gap-2.5 font-mono text-xs font-medium uppercase leading-normal tracking-[0.1em] text-violet-deep sm:max-lg:justify-center">
              <span aria-hidden="true" className="mt-[0.45em] size-2 flex-none rounded-full bg-violet shadow-[0_0_0_4px_rgba(79,61,184,.16)]" />
              Short videos with an AI presenter for TikTok, Instagram and YouTube
            </p>
            <h1
              id="hero-title"
              className="mt-3 font-display text-[clamp(2.5rem,0.85rem+4.1vw,4.75rem)] font-bold leading-[0.98] tracking-[-0.04em] text-ink sm:mt-[18px]"
            >
              <span className="block">Product in.</span>{' '}
              <span className="block">Campaign out.</span>{' '}
              <span className="block">
                Every sale{' '}
                <span className="-mx-[0.05em] bg-[linear-gradient(transparent_58%,var(--color-mint)_58%,var(--color-mint)_92%,transparent_92%)] box-decoration-clone px-[0.05em] text-violet">
                  traced.
                </span>
              </span>
            </h1>
            {/* On a phone the paragraph keeps its first sentence and the claim check; chapters 01 to 06 tell the rest. */}
            <p className="mt-4 max-w-[34em] text-[clamp(1.0625rem,0.98rem+0.42vw,1.3125rem)] leading-[1.55] text-slate sm:mt-[22px] sm:max-lg:mx-auto">
              For solo creators and small sellers. Upload a PDF or paste a link: the studio checks every claim against your source
              <span className="max-sm:hidden">, drafts short videos with a clearly labeled AI presenter</span> and waits for your approval.
              <span className="max-sm:hidden"> Then it follows each click through checkout, so you see what every sale&nbsp;earned.</span>
            </p>
            <CtaPair signupOpen={signupOpen} compact className="mt-6 sm:mt-7 sm:max-lg:justify-center" />
            {signupOpen ? (
              <p className="mt-[18px] max-w-[32em] text-[0.9375rem] leading-[1.55] text-slate max-sm:hidden sm:max-lg:mx-auto">{NO_KEYS_NOTE}</p>
            ) : (
              <p className="mt-3 text-[0.9375rem] leading-[1.55] text-ink">{INVITATION_LINE}</p>
            )}
          </div>

          <div className="relative min-w-0">
            <figure data-sample-scope="" className="m-0">
              <div
                aria-hidden="true"
                className="@container relative mx-auto grid w-full max-w-[460px] gap-2.5 sm:block sm:aspect-[100/128] sm:max-w-[520px] lg:max-w-none"
              >
                <div className={cx('absolute inset-[8%_0_3%_9%] z-0 hidden rounded-[36px] border border-line/70 sm:block forced-colors:hidden', STAGE_BACKDROP)} />

                <HeroPhone className="mx-auto w-[74cqi] text-[calc(74cqi/22)] sm:absolute sm:right-[2cqi] sm:top-[4cqi] sm:mx-0 sm:w-[58cqi] sm:text-[calc(58cqi/22)] motion-safe:animate-[lp-rise_0.8s_cubic-bezier(.2,.8,.2,1)_0.1s_both]" />

                <div className={cx('absolute -top-3.5 left-[max(0px,calc(13cqi-8px))] z-[3] text-[0.8125rem] sm:left-[26cqi] sm:top-0 sm:text-[length:2.6cqi]', 'motion-safe:animate-[lp-rise-sm_0.6s_cubic-bezier(.2,.8,.2,1)_0.8s_both]')}>
                  <span className="inline-flex items-center gap-[0.6em] whitespace-nowrap rounded-full border border-line bg-white py-[0.55em] pl-[0.8em] pr-[0.95em] font-semibold leading-[1.2] text-ink shadow-[0_1px_2px_rgba(27,23,64,.05),0_12px_32px_-12px_rgba(27,23,64,.22)]">
                    <span className="relative size-[0.7em] flex-none rounded-full bg-violet after:absolute after:-inset-[0.3em] after:rounded-full after:border-2 after:border-violet/35 motion-safe:after:animate-[lp-ping_2.4s_cubic-bezier(.2,.8,.2,1)_3]" />
                    <span>
                      AI presenter<span className="hidden sm:inline">, disclosed on every frame</span>
                    </span>
                  </span>
                </div>

                <div
                  className={cx(
                    FLOAT,
                    FLOAT_SHADOW,
                    '-mt-[34px] rounded-2xl border border-line bg-white px-[0.95em] pb-[0.9em] pt-[0.8em] sm:top-[14cqi] sm:mt-0',
                    'motion-safe:animate-[lp-rise-sm_0.6s_cubic-bezier(.2,.8,.2,1)_0.35s_both]',
                  )}
                >
                  <p className="flex items-center gap-[0.5em]">
                    <StepNo n={1} />
                    <span className="font-mono text-[0.75em] font-medium uppercase tracking-[0.08em] text-done">Claim checked</span>
                  </p>
                  <p className="mt-[0.45em] font-display text-[1.02em] font-semibold leading-[1.3] text-ink">“Plan meals and errands together.”</p>
                  <p className="mt-[0.6em] inline-flex items-center gap-[0.4em] rounded-[7px] bg-wash px-[0.55em] py-[0.2em] font-mono text-[0.8em] font-medium text-violet-deep">
                    <Icon name="pin" className="size-[1.1em]" />
                    Monday Map.pdf · p.4
                  </p>
                </div>

                <div
                  className={cx(
                    FLOAT,
                    FLOAT_SHADOW,
                    'rounded-2xl border border-line bg-white px-[0.7em] py-[0.75em] sm:top-[47cqi]',
                    'motion-safe:animate-[lp-rise-sm_0.6s_cubic-bezier(.2,.8,.2,1)_0.5s_both]',
                  )}
                >
                  <p className="flex items-center gap-[0.5em]">
                    <StepNo n={2} />
                    <span className="font-mono text-[0.8em] font-medium text-slate">/go/mm-b01</span>
                  </p>
                  <p className="mt-[0.55em] flex flex-wrap items-center gap-x-[0.25em] gap-y-[0.4em]">
                    <TraceStep delay="motion-safe:animate-[lp-trace-step_4.8s_ease-in-out_1.2s_3] motion-safe:after:animate-[lp-trace-ring_4.8s_ease-in-out_1.2s_3_both]">Click</TraceStep>
                    <Icon name="arrow" className="size-[0.8em] text-violet" />
                    <TraceStep delay="motion-safe:animate-[lp-trace-step_4.8s_ease-in-out_2s_3] motion-safe:after:animate-[lp-trace-ring_4.8s_ease-in-out_2s_3_both]">Checkout</TraceStep>
                    <Icon name="arrow" className="size-[0.8em] text-violet" />
                    <TraceStep paid delay="motion-safe:animate-[lp-trace-step_4.8s_ease-in-out_2.8s_3] motion-safe:after:animate-[lp-trace-ring_4.8s_ease-in-out_2.8s_3_both]">
                      <Icon name="check" className="size-[0.9em]" />
                      Paid
                    </TraceStep>
                  </p>
                </div>

                <div
                  className={cx(
                    FLOAT,
                    FLOAT_SHADOW,
                    'rounded-2xl bg-ink px-[0.95em] pb-[0.95em] pt-[0.8em] text-white sm:top-[64cqi] forced-colors:border forced-colors:border-[CanvasText]',
                    'motion-safe:animate-[lp-rise-sm_0.6s_cubic-bezier(.2,.8,.2,1)_0.65s_both]',
                  )}
                >
                  <p className="flex items-center gap-[0.5em]">
                    <StepNo n={3} dark />
                    <span className="font-mono text-[0.75em] font-medium uppercase tracking-[0.08em] text-lavender">What this video earned</span>
                  </p>
                  <p className="mt-[0.35em] font-sans text-[2.2em] font-semibold leading-none tracking-[-0.03em] text-mint proportional-nums">{p.worked.earned}</p>
                  <p className="mt-[0.3em] text-[0.8em] font-medium leading-[1.4] text-(--lp-on-ink)">after fees and production</p>
                  <p className="mt-[0.5em] border-t border-(--lp-ink-line) pt-[0.5em] text-[0.8em] leading-[1.4] text-(--lp-on-ink-muted)">
                    <span className="block">Worked example {p.worked.code}</span>
                    <span className="block">
                      {p.worked.paid} paid orders, {nbsp(p.period)}
                    </span>
                  </p>
                  <SampleTag className="mt-[0.7em] text-[0.74em] tracking-[0.06em]" />
                </div>
              </div>
              <figcaption className="sr-only">
                Illustration: a draft video for Monday Map, the sample planner built into the studio, presented by Nora, a fictional AI
                host. The label “Ad for Monday Map • AI presenter” is on every frame. Around it, in order: a claim checked against page 4
                of Monday Map.pdf; the video’s tracked link, /go/mm-b01, followed from click to checkout to paid; and what this video
                earned in {p.period}, {p.worked.earned} after fees and production, from {p.worked.paid} paid orders. All figures are
                simulated sample data.
              </figcaption>
            </figure>
            <div className="mt-5 flex justify-center motion-reduce:hidden lg:absolute lg:bottom-[1.5%] lg:left-0 lg:mt-0">
              <label className="group inline-flex min-h-11 cursor-pointer select-none items-center gap-2.5 rounded-full border border-(--lp-line-strong) bg-white/70 py-1.5 pl-1.5 pr-4 text-sm font-medium text-slate transition-[color,background-color,border-color] duration-150 hover:border-violet hover:text-ink has-checked:border-violet has-checked:bg-white has-checked:text-ink has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-violet">
                <input type="checkbox" className="lp-pause peer sr-only" />
                {/* The pause glyph stays; the tile fills in violet while the switch is on. */}
                <span
                  aria-hidden="true"
                  className="grid size-8 place-items-center rounded-full bg-wash text-violet transition-[color,background-color] duration-150 group-has-checked:bg-violet group-has-checked:text-white forced-colors:border forced-colors:border-[CanvasText]"
                >
                  <Icon name="pause" className="size-3.5" />
                </span>
                Pause animations
              </label>
            </div>
            {signupOpen ? <p className="mt-6 text-[0.9375rem] leading-[1.55] text-slate sm:hidden">{NO_KEYS_NOTE}</p> : null}
          </div>
        </div>

        <nav id="story" aria-labelledby="contents-title" className="relative mt-14 border-t border-(--lp-line-strong) pt-7">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1.5">
            <h2 id="contents-title" className="font-display text-xl font-semibold leading-[1.25] text-ink min-[1440px]:text-[1.375rem]">
              One sample planner, start to sale, in six chapters
            </h2>
            <p className="text-sm leading-normal text-slate">
              Monday Map is the sample product built into the studio. Every figure in this story is simulated sample data.
            </p>
          </div>
          <ol className="mt-[18px] grid grid-cols-2 gap-2 min-[720px]:grid-cols-3 min-[1100px]:grid-cols-6">
            {CONTENTS.map((item) => (
              <li key={item.href} className="min-w-0">
                <a
                  href={item.href}
                  className="flex h-full min-h-[76px] flex-col gap-1.5 rounded-[14px] border border-line bg-white/75 px-3.5 pb-[15px] pt-[13px] text-ink no-underline transition-[translate,border-color,background-color] duration-200 hover:-translate-y-0.5 hover:border-violet hover:bg-white motion-reduce:hover:translate-y-0"
                >
                  <span className="font-display text-sm font-semibold leading-none tabular-nums text-violet">{item.n}</span>
                  <span className="text-balance font-display text-[0.9375rem] font-semibold leading-[1.25]">{item.title}</span>
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </Wrap>
    </section>
  );
}
