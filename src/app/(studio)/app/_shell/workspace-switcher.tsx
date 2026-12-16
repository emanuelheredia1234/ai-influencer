import type { Role } from '@/db/types';
import type { Membership } from '@/server/core';
import { cx, Icon } from '@/ui';
import { switchWorkspaceAction } from './actions';

export const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer (read-only)',
};

export interface WorkspaceSwitcherProps {
  current: { id: string; name: string; isDemo: boolean };
  role: Role | null;
  memberships: Membership[];
  /** `dark` in the sidebar, `light` in the "More" sheet. */
  tone: 'dark' | 'light';
}

/**
 * The active workspace and the signed-in role, with the user's other workspaces one tap
 * away. A `<details>` with one small form per workspace: it works without JavaScript.
 */
export function WorkspaceSwitcher({ current, role, memberships, tone }: WorkspaceSwitcherProps) {
  const dark = tone === 'dark';
  const others = memberships.filter((membership) => membership.workspace.id !== current.id);

  const identity = (
    <div className="min-w-0 flex-1">
      <p className={cx('eyebrow', dark ? 'text-lavender' : 'text-slate')}>Workspace</p>
      <p className={cx('truncate font-display text-base font-semibold leading-6', dark ? 'text-white' : 'text-ink')} data-workspace-name="true">
        {current.name}
      </p>
      <p className={cx('truncate text-sm leading-5', dark ? 'text-lavender' : 'text-slate')} data-role="true">
        {role ? ROLE_LABEL[role] : 'No role'}
        {current.isDemo ? ' · sample data' : ''}
      </p>
    </div>
  );

  if (others.length === 0) {
    return <div className={cx('flex items-center gap-2 rounded-lg px-3 py-2', dark ? 'bg-ink-soft' : 'bg-mist')}>{identity}</div>;
  }

  return (
    // Keyed by workspace, so the list closes again once a switch has gone through.
    <details key={current.id} className={cx('group rounded-lg', dark ? 'bg-ink-soft' : 'bg-mist')}>
      <summary className="flex min-h-11 items-center gap-2 rounded-lg px-3 py-2">
        {identity}
        <span className={cx('flex flex-none items-center gap-1 text-sm font-medium', dark ? 'text-mint' : 'text-violet')}>
          <Icon name="swap" size={18} />
          <span className="sr-only">Switch workspace</span>
        </span>
      </summary>
      <ul className="space-y-1 px-1.5 pb-1.5">
        {others.map((membership) => (
          <li key={membership.workspace.id}>
            <form action={switchWorkspaceAction}>
              <input type="hidden" name="workspaceId" value={membership.workspace.id} />
              <button
                type="submit"
                className={cx(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-[0.9375rem] font-medium leading-5',
                  dark ? 'text-white hover:bg-ink' : 'text-ink hover:bg-white',
                )}
              >
                <span className="min-w-0 truncate">
                  <span className="sr-only">Switch to </span>
                  {membership.workspace.name}
                </span>
                <span className={cx('eyebrow flex-none', dark ? 'text-lavender' : 'text-slate')}>
                  {membership.workspace.isDemo ? 'Sample' : ROLE_LABEL[membership.role].split(' ')[0]}
                </span>
              </button>
            </form>
          </li>
        ))}
      </ul>
    </details>
  );
}
