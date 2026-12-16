import Link from 'next/link';
import type { ReactNode } from 'react';
import { cx } from './cx';

export interface TabItem {
  href: string;
  label: ReactNode;
  /** A count shown after the label, e.g. open conflicts. */
  count?: number;
}

export interface TabsProps {
  items: TabItem[];
  /** The `href` of the tab being shown. */
  current: string;
  /** Names the group of tabs, e.g. "Product sections". */
  label: string;
  className?: string;
}

/**
 * Tabs made of links: each tab is its own URL, so they work without JavaScript, can be
 * bookmarked and render on the server. The row scrolls sideways on a phone when it is long.
 */
export function Tabs({ items, current, label, className }: TabsProps) {
  return (
    <nav aria-label={label} className={cx('-mx-4 mb-5 overflow-x-auto border-b border-line px-4 sm:mx-0 sm:px-0', className)}>
      <ul className="flex min-w-max gap-1">
        {items.map((item) => {
          const active = item.href === current;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? 'page' : undefined}
                className={cx(
                  '-mb-px inline-flex min-h-11 items-center gap-2 border-b-2 px-3 text-[0.9375rem] font-medium leading-5',
                  active ? 'border-violet text-violet' : 'border-transparent text-slate hover:border-slate/40 hover:text-ink',
                )}
              >
                {item.label}
                {item.count !== undefined ? (
                  <span className={cx('num rounded-full px-1.5 text-xs leading-5', active ? 'bg-wash text-violet' : 'bg-mist text-slate')}>{item.count}</span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
