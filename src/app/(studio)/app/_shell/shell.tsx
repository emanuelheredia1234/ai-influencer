import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Ctx } from '@/server/core';
import { Icon, SampleBanner, Timestamp } from '@/ui';
import { signOutAction } from '@/app/(auth)/actions';
import { MoreSheet } from './more-sheet';
import { BOTTOM_BAR_ITEMS, MORE_ITEMS, NAV_ITEMS, type NavItem } from './nav-items';
import { NavLink } from './nav-link';
import type { ShellData } from './shell-data';
import { ROLE_LABEL, WorkspaceSwitcher } from './workspace-switcher';

function BrandMark({ size = 32 }: { size?: number }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" focusable="false" className="flex-none">
      <rect width="64" height="64" rx="14" fill="#2a2559" />
      <circle cx="32" cy="32" r="19" fill="none" stroke="#b8acf6" strokeWidth="4" />
      <path d="M27 23.5v17a1.5 1.5 0 0 0 2.3 1.27l13.2-8.5a1.5 1.5 0 0 0 0-2.54l-13.2-8.5A1.5 1.5 0 0 0 27 23.5z" fill="#a6f0cf" />
    </svg>
  );
}

function groupsOf(items: readonly NavItem[]): { group: NavItem['group']; items: NavItem[] }[] {
  const groups: { group: NavItem['group']; items: NavItem[] }[] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last.group === item.group) last.items.push(item);
    else groups.push({ group: item.group, items: [item] });
  }
  return groups;
}

function SignOutButton({ tone }: { tone: 'dark' | 'light' }) {
  return (
    <form action={signOutAction} className={tone === 'dark' ? 'flex-none' : undefined}>
      <button
        type="submit"
        className={
          tone === 'dark'
            ? 'flex min-h-11 items-center gap-2 rounded-lg px-3 text-sm font-medium text-lavender hover:bg-ink-soft hover:text-white pointer-fine:min-h-9'
            : 'flex min-h-12 w-full items-center justify-center gap-2 rounded-lg border border-slate/40 px-3 text-[0.9375rem] font-semibold text-ink hover:bg-mist'
        }
      >
        <Icon name="logout" size={tone === 'dark' ? 18 : 20} />
        Sign out
      </button>
    </form>
  );
}

/** Sidebar: shown from 768 px. */
function Sidebar({ ctx, shell }: { ctx: Ctx; shell: ShellData }) {
  return (
    <aside className="on-dark fixed inset-y-0 left-0 z-20 hidden w-60 flex-col bg-ink text-white md:flex" data-shell="sidebar">
      <div className="flex flex-none items-center gap-2.5 px-4 pb-2.5 pt-3.5">
        <BrandMark size={28} />
        <span className="font-display text-[0.9375rem] font-semibold leading-5">AI Influencer Studio</span>
      </div>
      <div className="flex-none px-3 pb-2">
        <WorkspaceSwitcher current={ctx.workspace} role={ctx.actor.role} memberships={shell.memberships} tone="dark" />
      </div>
      <nav aria-label="Console" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {groupsOf(NAV_ITEMS).map(({ group, items }) => (
          <div key={group}>
            {group === 'Today' ? null : <p className="eyebrow px-3 pb-0.5 pt-2 leading-4 text-lavender">{group}</p>}
            <ul>
              {items.map((item) => (
                <li key={item.href}>
                  <NavLink {...item} variant="sidebar" badge={item.href === '/app' ? shell.attentionCount : 0} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="flex flex-none items-center gap-1 border-t border-ink-soft py-1.5 pl-6 pr-2">
        <p className="min-w-0 flex-1 truncate text-sm leading-5 text-white" title={`Signed in as ${ctx.actor.name}`}>
          <span className="sr-only">Signed in as </span>
          {ctx.actor.name}
        </p>
        <SignOutButton tone="dark" />
      </div>
    </aside>
  );
}

/** Top bar on phones: which workspace this is and in what role. */
function MobileHeader({ ctx }: { ctx: Ctx }) {
  return (
    <header className="on-dark flex min-h-13 items-center gap-2.5 bg-ink px-4 py-2 text-white md:hidden" data-shell="mobile-header">
      <BrandMark size={28} />
      <div className="min-w-0 flex-1">
        <p className="truncate font-display text-[0.9375rem] font-semibold leading-5">{ctx.workspace.name}</p>
        <p className="truncate text-xs leading-4 text-lavender">{ctx.actor.role ? ROLE_LABEL[ctx.actor.role] : 'No role'}</p>
      </div>
    </header>
  );
}

/** Bottom tab bar on phones: four destinations and "More". */
function BottomBar({ ctx, shell }: { ctx: Ctx; shell: ShellData }) {
  return (
    <nav aria-label="Primary" className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-line bg-white md:hidden" data-shell="bottom-bar">
      <ul className="mx-auto flex max-w-lg">
        {BOTTOM_BAR_ITEMS.map((item) => (
          <li key={item.href} className="min-w-0 flex-1">
            <NavLink {...item} variant="tab" badge={item.href === '/app' ? shell.attentionCount : 0} />
          </li>
        ))}
        <li className="min-w-0 flex-1">
          <MoreSheet activeHrefs={MORE_ITEMS.map((item) => item.href)}>
            <WorkspaceSwitcher current={ctx.workspace} role={ctx.actor.role} memberships={shell.memberships} tone="light" />
            <ul className="mt-4 grid grid-cols-2 gap-2" aria-label="More pages">
              {MORE_ITEMS.map((item) => (
                <li key={item.href} className="min-w-0">
                  <NavLink {...item} variant="sheet" />
                </li>
              ))}
            </ul>
            <div className="mt-4 border-t border-line pt-4">
              <p className="mb-2 truncate text-sm leading-5 text-slate">
                Signed in as <span className="font-medium text-ink">{ctx.actor.name}</span>
              </p>
              <SignOutButton tone="light" />
            </div>
          </MoreSheet>
        </li>
      </ul>
    </nav>
  );
}

function PausedBanner({ ctx, shell }: { ctx: Ctx; shell: ShellData }) {
  if (!shell.pause.pausedAt) return null;
  return (
    <div role="status" data-paused-banner="true" className="flex gap-3 border-b border-held-line bg-held-tint px-4 py-3 text-sm leading-5 text-ink sm:px-6 md:px-8">
      <Icon name="pause" className="mt-0.5 text-held" />
      <p className="min-w-0">
        <strong className="font-semibold">Marketing work is paused</strong> since{' '}
        <Timestamp at={shell.pause.pausedAt} timeZone={ctx.workspace.settings.timezone} />
        {shell.pause.reason ? <>: {shell.pause.reason}</> : null}. Payments, deliveries of paid purchases, opt-outs and refunds keep
        working.{' '}
        <Link href="/app/settings" className="font-semibold text-violet underline underline-offset-2">
          Open Settings
        </Link>
      </p>
    </div>
  );
}

/**
 * The frame around every console page: sidebar from 768 px; below that a top bar, a bottom
 * tab bar and the "More" sheet. Shows the SAMPLE DATA strip in a demo workspace and a
 * notice while the workspace is paused.
 */
export function ConsoleShell({ ctx, shell, children }: { ctx: Ctx; shell: ShellData; children: ReactNode }) {
  return (
    <div className="min-h-dvh">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-white focus:px-4 focus:py-3 focus:font-semibold focus:text-violet focus:shadow-lg"
      >
        Skip to content
      </a>
      <Sidebar ctx={ctx} shell={shell} />
      <div className="md:pl-60">
        <div className="sticky top-0 z-20">
          <MobileHeader ctx={ctx} />
          {ctx.workspace.isDemo ? <SampleBanner /> : null}
        </div>
        <PausedBanner ctx={ctx} shell={shell} />
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-6xl px-4 pb-28 pt-5 outline-none sm:px-6 md:px-8 md:pb-12 md:pt-8">
          {children}
        </main>
      </div>
      <BottomBar ctx={ctx} shell={shell} />
    </div>
  );
}
