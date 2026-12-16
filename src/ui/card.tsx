import type { ReactNode } from 'react';
import { cx } from './cx';
import { Eyebrow } from './page-header';

export interface CardProps {
  children: ReactNode;
  /** Heading of the card (`<h2>`). */
  title?: ReactNode;
  eyebrow?: ReactNode;
  /** Controls on the right of the heading. */
  actions?: ReactNode;
  /** `plain` white (default), `wash` violet tint, `mist` grey tint. */
  tone?: 'plain' | 'wash' | 'mist';
  /** Set false when the content brings its own edge-to-edge layout (a table, a list). */
  padded?: boolean;
  className?: string;
  /** For `aria-labelledby` and in-page links. */
  id?: string;
}

/** A bordered panel: the basic container for content on a console page. */
export function Card({ children, title, eyebrow, actions, tone = 'plain', padded = true, className, id }: CardProps) {
  const surface = { plain: 'bg-white', wash: 'bg-wash', mist: 'bg-mist' }[tone];
  const hasHeader = Boolean(title || eyebrow || actions);
  return (
    <section id={id} className={cx('overflow-hidden rounded-xl border border-line', surface, className)}>
      {hasHeader ? (
        <div className={cx('flex flex-wrap items-start justify-between gap-3 px-4 pt-4 sm:px-5', !padded && 'border-b border-line pb-3')}>
          <div className="min-w-0">
            {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
            {title ? <h2 className="text-lg font-semibold leading-6 text-ink">{title}</h2> : null}
          </div>
          {actions ? <div className="flex flex-none flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className={cx(padded && 'px-4 pb-4 sm:px-5 sm:pb-5', padded && (hasHeader ? 'pt-3' : 'pt-4 sm:pt-5'))}>{children}</div>
    </section>
  );
}

export interface DarkPanelProps {
  children: ReactNode;
  title?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/**
 * A deep navy panel for the one thing a page wants noticed first (a headline number, the
 * next decision). Text inside is white; use `text-lavender` for secondary text and
 * `text-mint` for highlights.
 */
export function DarkPanel({ children, title, eyebrow, actions, className }: DarkPanelProps) {
  return (
    <section className={cx('on-dark rounded-xl bg-ink p-4 text-white sm:p-5', className)}>
      {title || eyebrow || actions ? (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {eyebrow ? <Eyebrow tone="lavender">{eyebrow}</Eyebrow> : null}
            {title ? <h2 className="text-lg font-semibold leading-6 text-white">{title}</h2> : null}
          </div>
          {actions ? <div className="flex flex-none flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}
