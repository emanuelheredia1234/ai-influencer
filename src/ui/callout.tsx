import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './icon';

export type CalloutTone = 'info' | 'warning' | 'held' | 'success';

const TONE: Record<CalloutTone, { box: string; icon: IconName; iconColor: string }> = {
  info: { box: 'border-lavender bg-wash text-ink', icon: 'info', iconColor: 'text-violet' },
  warning: { box: 'border-review-line bg-review-tint text-ink', icon: 'alert', iconColor: 'text-review' },
  held: { box: 'border-held-line bg-held-tint text-ink', icon: 'pause', iconColor: 'text-held' },
  success: { box: 'border-done-line bg-done-tint text-ink', icon: 'check', iconColor: 'text-done' },
};

export interface CalloutProps {
  /** `info` explains, `warning` cautions, `held` says something is stopped, `success` confirms. */
  tone?: CalloutTone;
  /** One line that says what happened. */
  title?: ReactNode;
  /** What it means and what the owner can do next. */
  children?: ReactNode;
  /** A button or link for the next step. */
  action?: ReactNode;
  /**
   * Announce the message to screen readers when it appears: `polite` for results,
   * `assertive` for errors. Leave it out for text that is part of the page from the start.
   */
  live?: 'polite' | 'assertive';
  className?: string;
}

/** A boxed message inside the page flow. */
export function Callout({ tone = 'info', title, children, action, live, className }: CalloutProps) {
  const style = TONE[tone];
  return (
    <div
      role={live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined}
      data-tone={tone}
      className={cx('flex gap-3 rounded-xl border p-4', style.box, className)}
    >
      <Icon name={style.icon} className={cx('mt-0.5', style.iconColor)} />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-semibold leading-6">{title}</p> : null}
        {children ? <div className={cx('text-[0.9375rem] leading-6', Boolean(title) && 'mt-0.5')}>{children}</div> : null}
        {action ? <div className="mt-3 flex flex-wrap gap-2">{action}</div> : null}
      </div>
    </div>
  );
}
