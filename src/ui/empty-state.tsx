import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './icon';

export interface EmptyStateProps {
  /** What is missing, in plain words: "No orders yet". */
  title: ReactNode;
  /** What will appear here, and what makes it appear. */
  children?: ReactNode;
  icon?: IconName;
  /** The one next step, usually a LinkButton. */
  action?: ReactNode;
  /** `card` draws its own dashed panel; `plain` sits inside another container. */
  variant?: 'card' | 'plain';
  className?: string;
}

/** Shown where content will be once there is some. Says what belongs here and how it gets here. */
export function EmptyState({ title, children, icon = 'file', action, variant = 'card', className }: EmptyStateProps) {
  return (
    <div
      className={cx(
        'flex flex-col items-start gap-3',
        variant === 'card' && 'rounded-xl border border-dashed border-slate/40 bg-white p-5 sm:p-6',
        className,
      )}
    >
      <span className="flex size-10 items-center justify-center rounded-lg bg-wash text-violet">
        <Icon name={icon} />
      </span>
      <div className="min-w-0">
        <h2 className="text-lg font-semibold leading-6 text-ink">{title}</h2>
        {children ? <div className="mt-1 max-w-prose text-[0.9375rem] leading-6 text-slate">{children}</div> : null}
      </div>
      {action ? <div className="flex flex-wrap gap-2">{action}</div> : null}
    </div>
  );
}
