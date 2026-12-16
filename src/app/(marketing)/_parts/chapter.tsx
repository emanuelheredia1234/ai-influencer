import type { ReactNode } from 'react';
import { cx } from '@/ui';
import { ChapterHead, Wrap } from './ui';

const BACKGROUND = {
  white: 'bg-white',
  wash: 'bg-wash',
  mist: 'bg-mist',
  ink: 'on-dark bg-ink text-white',
} as const;

/**
 * The copy column follows the reader beside a taller illustration, from 1000 px wide and 720 px
 * tall: the copy of chapters 02, 04 and 05 (at most about 620 px) then fits under the header
 * with room to spare, so its end is never cut off. Chapters 01 and 03, whose copy is nearly as
 * tall as their illustrations, centre it instead (`copy="center"`).
 */
export const STICKY = '[@media(min-width:1000px)_and_(min-height:720px)]:sticky [@media(min-width:1000px)_and_(min-height:720px)]:top-[88px]';

/** A section of the page with the vertical rhythm every chapter and section shares. */
export function Band({
  id,
  labelledBy,
  tone,
  className,
  children,
}: {
  id?: string;
  labelledBy: string;
  tone: keyof typeof BACKGROUND;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={labelledBy} className={cx('relative overflow-clip py-[clamp(52px,6.5vw,100px)]', BACKGROUND[tone], className)}>
      {tone === 'ink' ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-[10%] -top-[20%] aspect-square w-[70%] bg-[radial-gradient(closest-side,rgba(79,61,184,.45),rgba(79,61,184,0)_70%)]"
        />
      ) : null}
      <Wrap className="relative">{children}</Wrap>
    </section>
  );
}

/**
 * One chapter of the story: number, kicker and title across the top; copy and illustrations
 * side by side from 1000 px (illustrations first in the flipped chapters), stacked below.
 */
export function Chapter({
  n,
  kicker,
  title,
  tone,
  flip = false,
  align = 'sticky',
  copy,
  children,
}: {
  n: number;
  kicker: string;
  title: ReactNode;
  tone: keyof typeof BACKGROUND;
  flip?: boolean;
  /** How the copy column sits beside the illustrations from 1000 px: following the reader, or centred. */
  align?: 'sticky' | 'center';
  copy: ReactNode;
  children: ReactNode;
}) {
  const dark = tone === 'ink';
  return (
    <Band id={`chapter-${n}`} labelledBy={`ch${n}-title`} tone={tone}>
      <div
        className={cx(
          'grid gap-7 min-[1000px]:items-start min-[1000px]:gap-x-16 min-[1000px]:gap-y-12',
          flip ? 'min-[1000px]:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]' : 'min-[1000px]:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]',
        )}
      >
        <div className="min-[1000px]:col-span-2">
          <ChapterHead n={n} kicker={kicker} title={title} id={`ch${n}-title`} dark={dark} />
        </div>
        <div
          className={cx(
            'min-w-0 min-[1000px]:row-start-2',
            flip ? 'min-[1000px]:col-start-2' : 'min-[1000px]:col-start-1',
            align === 'sticky' ? STICKY : 'min-[1000px]:self-center',
          )}
        >
          {copy}
        </div>
        <div className={cx('grid min-w-0 gap-5 min-[1000px]:row-start-2', flip ? 'min-[1000px]:col-start-1' : 'min-[1000px]:col-start-2')}>{children}</div>
      </div>
    </Band>
  );
}

export function Lede({ children, dark }: { children: ReactNode; dark?: boolean }) {
  return (
    <p className={cx('max-w-[34em] text-[clamp(1.1875rem,1.05rem+0.55vw,1.4375rem)] font-medium leading-[1.5]', dark ? 'text-white' : 'text-ink')}>{children}</p>
  );
}

/**
 * A paragraph of chapter copy: 17 px, 16 px on small phones. `wide` paragraphs only appear from
 * 640 px: on a phone they repeat what the illustration right below already shows.
 */
export function Body({ children, dark, wide, className }: { children: ReactNode; dark?: boolean; wide?: boolean; className?: string }) {
  return (
    <p
      className={cx(
        'mt-[1.15em] max-w-[34em] text-[1.0625rem] leading-[1.65] max-[420px]:text-base',
        dark ? 'text-(--lp-on-ink-muted)' : 'text-slate',
        wide && 'max-sm:hidden',
        className,
      )}
    >
      {children}
    </p>
  );
}
