import type { IconName } from '@/ui';

export interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  /** Heading the item sits under in the sidebar. */
  group: 'Today' | 'Build' | 'Release' | 'Money' | 'Workspace';
}

/** The console's navigation, in order (docs/ARCHITECTURE.md §15). */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: '/app', label: 'Home', icon: 'home', group: 'Today' },
  { href: '/app/products', label: 'Products', icon: 'box', group: 'Build' },
  { href: '/app/campaigns', label: 'Campaigns', icon: 'megaphone', group: 'Build' },
  { href: '/app/presenters', label: 'Presenters', icon: 'user', group: 'Build' },
  { href: '/app/publish', label: 'Publish', icon: 'send', group: 'Release' },
  { href: '/app/links', label: 'Links', icon: 'link', group: 'Release' },
  { href: '/app/pages', label: 'Pages', icon: 'page', group: 'Release' },
  { href: '/app/experiments', label: 'Experiments', icon: 'flask', group: 'Release' },
  { href: '/app/orders', label: 'Orders', icon: 'receipt', group: 'Money' },
  { href: '/app/revenue', label: 'Revenue', icon: 'chart', group: 'Money' },
  { href: '/app/budget', label: 'Budget', icon: 'wallet', group: 'Money' },
  { href: '/app/portfolio', label: 'Portfolio', icon: 'grid', group: 'Money' },
  { href: '/app/ideas', label: 'Ideas', icon: 'bulb', group: 'Workspace' },
  { href: '/app/activity', label: 'Activity', icon: 'activity', group: 'Workspace' },
  { href: '/app/settings', label: 'Settings', icon: 'settings', group: 'Workspace' },
];

/** The four destinations on the phone's bottom bar; the fifth tab is "More". */
export const BOTTOM_BAR_HREFS: readonly string[] = ['/app', '/app/campaigns', '/app/publish', '/app/revenue'];

export const BOTTOM_BAR_ITEMS: readonly NavItem[] = NAV_ITEMS.filter((item) => BOTTOM_BAR_HREFS.includes(item.href));

/** Everything that is not on the bottom bar: the contents of the "More" sheet. */
export const MORE_ITEMS: readonly NavItem[] = NAV_ITEMS.filter((item) => !BOTTOM_BAR_HREFS.includes(item.href));

/** Home matches only itself; every other item also matches the pages beneath it. */
export function isActivePath(pathname: string, href: string): boolean {
  if (href === '/app') return pathname === '/app';
  return pathname === href || pathname.startsWith(`${href}/`);
}
