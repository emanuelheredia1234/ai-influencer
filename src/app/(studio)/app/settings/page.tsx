import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { EmptyState, Icon, PageHeader, type IconName } from '@/ui';

export const metadata: Metadata = { title: 'Settings' };

const SECTIONS: { href: string; title: string; body: string; icon: IconName }[] = [
  { href: '/app/settings/members', title: 'Members', body: 'People with access, their roles, and pending invitations.', icon: 'user' },
  {
    href: '/app/settings/connections',
    title: 'Connections',
    body: 'Providers, and whether each one is live, on test credentials or simulated.',
    icon: 'link',
  },
];

/** Placeholder index: the operations domain replaces this page. It depends only on the shell and `@/ui`. */
export default async function SettingsPage() {
  await getPageCtx();
  return (
    <>
      <PageHeader
        eyebrow="Workspace"
        title="Settings"
        description="Who has access, what is connected, and what the studio may do on its own."
      />
      <ul className="mb-4 grid gap-3 sm:grid-cols-2">
        {SECTIONS.map((section) => (
          <li key={section.href}>
            <Link href={section.href} className="flex h-full min-h-11 items-start gap-3 rounded-xl border border-line bg-white p-4 hover:border-violet">
              <span className="flex size-10 flex-none items-center justify-center rounded-lg bg-wash text-violet">
                <Icon name={section.icon} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-display text-lg font-semibold leading-6 text-ink">{section.title}</span>
                <span className="mt-0.5 block text-[0.9375rem] leading-6 text-slate">{section.body}</span>
              </span>
              <Icon name="chevronRight" className="mt-1 text-slate" />
            </Link>
          </li>
        ))}
      </ul>
      <EmptyState icon="settings" title="More settings will appear here">
        The pause control, permissions and automation scopes (which accounts, actions, time windows and maximum cost the studio may
        handle without asking), and workspace defaults such as currency, time zone and the monthly limit.
      </EmptyState>
    </>
  );
}
