'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cx } from '@/ui/cx';
import { Icon, type IconName } from '@/ui/icon';
import { isActivePath } from './nav-items';

export interface NavLinkProps {
  href: string;
  label: string;
  icon: IconName;
  /** Where the link is drawn: the sidebar, the phone's bottom bar, or the "More" sheet. */
  variant: 'sidebar' | 'tab' | 'sheet';
  /** A count shown on the item (open HELD and REVIEW items on Home). Hidden when zero. */
  badge?: number;
  /** What the count means, for screen readers: "need attention". */
  badgeLabel?: string;
}

const BASE: Record<NavLinkProps['variant'], string> = {
  sidebar: 'relative flex min-h-11 items-center gap-3 rounded-lg px-3 text-[0.9375rem] font-medium leading-5 pointer-fine:min-h-8',
  tab: 'relative flex min-h-14 w-full flex-col items-center justify-center gap-0.5 px-1 text-[0.6875rem] font-medium leading-4',
  sheet: 'relative flex min-h-12 items-center gap-3 rounded-lg border px-3 text-[0.9375rem] font-medium leading-5',
};

const IDLE: Record<NavLinkProps['variant'], string> = {
  sidebar: 'text-lavender hover:bg-ink-soft hover:text-white',
  tab: 'text-slate',
  sheet: 'border-line text-ink',
};

const ACTIVE: Record<NavLinkProps['variant'], string> = {
  sidebar: 'bg-ink-soft text-white',
  tab: 'text-violet',
  sheet: 'border-violet bg-wash text-violet',
};

/** A navigation link that knows whether it points at the current page. */
export function NavLink({ href, label, icon, variant, badge = 0, badgeLabel = 'need attention' }: NavLinkProps) {
  const active = isActivePath(usePathname() ?? '', href);
  const count = badge > 99 ? '99+' : String(badge);
  return (
    <Link href={href} aria-current={active ? 'page' : undefined} className={cx(BASE[variant], active ? ACTIVE[variant] : IDLE[variant])}>
      {active && variant === 'sidebar' ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-mint" /> : null}
      {active && variant === 'tab' ? <span aria-hidden="true" className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-violet" /> : null}
      <Icon name={icon} size={variant === 'tab' ? 22 : 20} />
      <span className={variant === 'tab' ? undefined : 'min-w-0 flex-1 truncate'}>{label}</span>
      {badge > 0 ? (
        <span
          data-nav-badge="true"
          className={cx(
            'num rounded-full px-1.5 text-xs font-medium leading-5',
            variant === 'sidebar' ? 'bg-mint text-ink' : 'bg-violet text-white',
            variant === 'tab' && 'absolute left-1/2 top-1.5 ml-2 min-w-5 text-center',
          )}
        >
          {count}
          <span className="sr-only"> {badgeLabel}</span>
        </span>
      ) : null}
    </Link>
  );
}
