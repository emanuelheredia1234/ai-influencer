import type { ReactNode } from 'react';
import { cx } from '@/ui';
import { SAMPLE_TAG } from './figures';
import type { IconName } from './sprite';

/**
 * A decorative icon from the page's sprite. It is 1.15em square unless `className` sets a
 * `size-*` of its own (utilities are never stacked against each other).
 */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  const sized = className?.includes('size-') ? '' : 'size-[1.15em]';
  return (
    <svg aria-hidden="true" focusable="false" className={cx('flex-none align-[-0.2em]', sized, className)}>
      <use href={`#lp-${name}`} />
    </svg>
  );
}

/** Keeps a short phrase on one line ("December 2026", "16 of 18"): its spaces become non-breaking. */
export function nbsp(text: string): string {
  return text.replace(/ /g, '\u00a0');
}

/** The amber "Sample data · simulated" tag: the same language as the console's SAMPLE DATA strip. */
export function SampleTag({ className }: { className?: string }) {
  return (
    <span
      data-sample-tag=""
      className={cx(
        'eyebrow inline-flex flex-none items-center gap-[0.45em] whitespace-nowrap rounded-md border border-review-line bg-review-tint px-2 text-review',
        'before:size-[5px] before:flex-none before:rounded-full before:bg-current forced-colors:border-[CanvasText]',
        className,
      )}
    >
      {SAMPLE_TAG}
    </span>
  );
}

/** Page width: 1200 px of content, with a 20 / 32 / 48 px gutter. */
export function Wrap({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('mx-auto w-full max-w-[1296px] px-5 sm:px-8 min-[1100px]:px-12', className)}>{children}</div>;
}

/** Small mono label above a heading, with a short rule in front. */
export function Kicker({ children, dark, className }: { children: ReactNode; dark?: boolean; className?: string }) {
  return (
    <p
      className={cx(
        'flex items-center gap-2.5 font-mono text-xs font-medium uppercase leading-normal tracking-[0.1em]',
        'before:h-px before:w-7 before:flex-none before:bg-current',
        dark ? 'text-mint' : 'text-violet-deep',
        className,
      )}
    >
      {children}
    </p>
  );
}

export type CtaVariant = 'primary' | 'secondary' | 'ghost' | 'mint' | 'outline';

const CTA_VARIANT: Record<CtaVariant, string> = {
  primary: 'border border-transparent bg-violet text-white shadow-[inset_0_1px_0_rgba(255,255,255,.18),0_10px_22px_-10px_rgba(79,61,184,.8)] hover:bg-violet-deep',
  secondary: 'border border-(--lp-line-strong) bg-white text-ink shadow-[0_1px_2px_rgba(27,23,64,.06),0_2px_8px_rgba(27,23,64,.05)] hover:border-ink',
  ghost: 'border border-transparent text-ink hover:bg-ink/6',
  mint: 'border border-transparent bg-mint text-ink shadow-[0_12px_28px_-12px_rgba(166,240,207,.7)] hover:bg-[#c4f6df]',
  outline: 'border border-lavender/55 bg-white/2 text-white hover:border-lavender hover:bg-white/8',
};

/**
 * A link styled as a button. Same-origin paths only. Every variant has a border (transparent
 * where none shows), so in forced-colors mode each one is drawn as a box and all are the same height.
 */
export function CtaLink({
  href,
  children,
  variant = 'primary',
  size = 'lg',
  arrow = false,
  className,
}: {
  href: '/register' | '/login';
  children: ReactNode;
  variant?: CtaVariant;
  size?: 'lg' | 'sm';
  arrow?: boolean;
  className?: string;
}) {
  return (
    <a
      href={href}
      className={cx(
        'group inline-flex select-none items-center justify-center gap-2 whitespace-nowrap font-sans font-semibold leading-[1.1] tracking-[-0.005em] no-underline',
        'transition-[background-color,border-color,color,box-shadow] duration-150 active:translate-y-px',
        size === 'lg' ? 'min-h-[52px] rounded-[14px] px-[1.4em] text-[1.0625rem]' : 'min-h-11 rounded-[10px] px-[0.95em] text-[0.9375rem] pointer-fine:min-h-10',
        CTA_VARIANT[variant],
        className,
      )}
    >
      {children}
      {arrow ? <Icon name="arrow" className="size-[1.1em] transition-[translate] duration-200 ease-out group-hover:translate-x-[3px] motion-reduce:group-hover:translate-x-0" /> : null}
    </a>
  );
}

/**
 * A look-alike control inside an illustration: not interactive, hidden from assistive tech.
 * `look`: the primary violet button, a quiet white one, or the small action link of a queue row.
 * It is drawn smaller and flatter than the page's own buttons (a lighter violet, no shadow, no
 * arrow) and keeps the default cursor, so it reads as part of a screenshot, not as a door.
 */
export function FakeButton({
  children,
  look = 'primary',
  size = 'md',
  className,
}: {
  children: ReactNode;
  look?: 'primary' | 'quiet' | 'action';
  size?: 'md' | 'sm';
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex cursor-default select-none items-center justify-center whitespace-nowrap rounded-[9px] font-sans font-semibold leading-none',
        size === 'sm' ? 'min-h-[30px] px-3 text-[0.8125rem]' : 'min-h-[34px] px-[0.9em] text-sm',
        look === 'primary' ? 'bg-violet/80 text-white' : 'border border-(--lp-line-strong) bg-white',
        look === 'quiet' ? 'text-ink' : look === 'action' ? 'text-violet-deep' : '',
        className,
      )}
    >
      {children}
    </span>
  );
}

const PANEL_SHADOW = 'shadow-[0_1px_2px_rgba(27,23,64,.05),0_12px_32px_-12px_rgba(27,23,64,.22)]';

/** A white product surface inside an illustration. */
export function Panel({ children, className, sample }: { children: ReactNode; className?: string; sample?: boolean }) {
  return (
    <div
      data-sample-scope={sample ? '' : undefined}
      className={cx('min-w-0 rounded-[20px] border border-line bg-white p-4 text-ink sm:p-6 forced-colors:border-[CanvasText]', PANEL_SHADOW, className)}
    >
      {children}
    </div>
  );
}

/** The title row of a panel: its title on the left, a tag or chip on the right (wrapping under it on a phone). */
export function PanelBar({ title, children, className }: { title: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cx('mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line pb-3.5', className)}>
      <p className="min-w-0 text-balance font-display text-[1.0625rem] font-semibold leading-[1.3]">{title}</p>
      {children}
    </div>
  );
}

/** An illustration of the studio: a figure with a visible caption that says so. */
export function Vignette({ children, caption, dark, className }: { children: ReactNode; caption?: ReactNode; dark?: boolean; className?: string }) {
  return (
    <figure className={cx('m-0 min-w-0', className)}>
      {children}
      {caption ? (
        <figcaption className={cx('mt-3 max-w-[46em] text-sm leading-normal', dark ? 'text-(--lp-on-ink-muted)' : 'text-slate')}>{caption}</figcaption>
      ) : null}
    </figure>
  );
}

/**
 * A disclosure that folds a secondary illustration on a phone (the quality review, the
 * connections list): a card-like summary row with the FAQ's plus icon, the content below it
 * when opened. The focus ring follows the card's rounded edge.
 */
export function Disclosure({ summary, children, dark, className }: { summary: ReactNode; children: ReactNode; dark?: boolean; className?: string }) {
  return (
    <details
      className={cx(
        'group min-w-0 rounded-[20px] border forced-colors:border-[CanvasText]',
        dark ? 'border-(--lp-ink-line) bg-white/3 text-(--lp-on-ink)' : 'border-line bg-white/70 text-ink',
        className,
      )}
    >
      <summary className={cx('flex min-h-14 items-center gap-3 rounded-[20px] px-4 py-3 font-display text-base font-semibold leading-[1.3]', dark ? 'text-white' : 'text-ink')}>
        <span className="min-w-0 flex-1 text-balance">{summary}</span>
        <span
          aria-hidden="true"
          className={cx(
            'grid size-7 flex-none place-items-center rounded-full border transition-[rotate] duration-200 group-open:rotate-45 motion-reduce:transition-none',
            dark ? 'border-lavender/45 text-mint' : 'border-(--lp-line-strong) text-violet',
          )}
        >
          <Icon name="plus" className="size-3.5" />
        </span>
      </summary>
      <div className="px-4 pb-4">{children}</div>
    </details>
  );
}

/** The brand mark of src/app/icon.svg. */
export function BrandMark({ size = 32, tile = '#1b1740' }: { size?: number; tile?: string }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" focusable="false" className="flex-none">
      <rect width="64" height="64" rx="14" fill={tile} />
      <circle cx="32" cy="32" r="19" fill="none" stroke="#b8acf6" strokeWidth="4" />
      <path d="M27 23.5v17a1.5 1.5 0 0 0 2.3 1.27l13.2-8.5a1.5 1.5 0 0 0 0-2.54l-13.2-8.5A1.5 1.5 0 0 0 27 23.5z" fill="#a6f0cf" />
    </svg>
  );
}

/**
 * A headline written as sentences: each sentence starts its own line and wraps and balances on
 * its own, so a pair like "You approve. / Then it goes out." never breaks mid-sentence. The space
 * between the lines keeps the heading's text (and its accessible name) one readable sentence pair.
 */
export function Lines({ lines }: { lines: readonly string[] }) {
  return (
    <>
      {lines.map((line, index) => (
        <span key={line}>
          {index > 0 ? ' ' : null}
          <span className="block text-balance">{line}</span>
        </span>
      ))}
    </>
  );
}

/**
 * The head of a story chapter: a large decorative number, the kicker (read as "Chapter N: …")
 * and the chapter title.
 */
export function ChapterHead({ n, kicker, title, id, dark }: { n: number; kicker: string; title: ReactNode; id: string; dark?: boolean }) {
  return (
    <header className="grid grid-cols-[auto_minmax(0,1fr)] items-end gap-x-4 sm:gap-x-7 min-[1000px]:grid-cols-[160px_minmax(0,1fr)]">
      <p
        aria-hidden="true"
        className={cx(
          'w-fit bg-clip-text pb-[0.04em] font-display text-[clamp(3rem,1.6rem+5.6vw,7.5rem)] font-bold leading-[0.8] tracking-[-0.05em] text-transparent sm:row-span-2',
          dark ? 'bg-linear-[165deg] from-mint from-5% to-lavender to-90%' : 'bg-linear-[165deg] from-violet from-10% to-lavender to-95%',
          'forced-colors:bg-none forced-colors:text-[CanvasText]',
        )}
      >
        {String(n).padStart(2, '0')}
      </p>
      <Kicker dark={dark} className="self-end pb-[0.2em] sm:self-auto sm:pb-0">
        <span className="sr-only">Chapter {n}: </span>
        {kicker}
      </Kicker>
      <h2
        id={id}
        className={cx(
          'col-span-2 mt-3 text-balance font-display text-[clamp(2.125rem,1.4rem+2.7vw,3.875rem)] font-bold leading-[1.02] tracking-[-0.035em] sm:col-span-1 sm:col-start-2',
          dark ? 'text-white' : 'text-ink',
        )}
      >
        {title}
      </h2>
    </header>
  );
}

/** A heading block for the sections after the story (kicker, H2, lede). */
export function SectionHead({ kicker, title, lede, id, className }: { kicker: string; title: ReactNode; lede?: ReactNode; id: string; className?: string }) {
  return (
    <div className={cx('max-w-[760px]', className)}>
      <Kicker>{kicker}</Kicker>
      <h2 id={id} className="mt-3 text-balance font-display text-[clamp(2rem,1.35rem+2.5vw,3.5rem)] font-bold leading-[1.03] tracking-[-0.035em] text-ink">
        {title}
      </h2>
      {lede ? <p className="mt-4 max-w-[36em] text-[clamp(1.0625rem,1rem+0.35vw,1.25rem)] leading-[1.55] text-slate">{lede}</p> : null}
    </div>
  );
}
