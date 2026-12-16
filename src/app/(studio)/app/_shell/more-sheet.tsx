'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, type MouseEvent, type ReactNode } from 'react';
import { cx } from '@/ui/cx';
import { Icon } from '@/ui/icon';
import { isActivePath } from './nav-items';

/**
 * The fifth tab of the phone's bottom bar. It opens a bottom sheet with the rest of the
 * navigation, the workspace switcher and sign-out (passed in as `children`, rendered on the
 * server). A native modal `<dialog>`: focus stays inside, Escape and the backdrop close it.
 */
export function MoreSheet({ children, activeHrefs }: { children: ReactNode; activeHrefs: readonly string[] }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pathname = usePathname() ?? '';
  const active = activeHrefs.some((href) => isActivePath(pathname, href));

  // Following a link in the sheet changes the path: close the sheet behind it.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
  }, [pathname]);

  function onDialogClick(event: MouseEvent<HTMLDialogElement>) {
    const target = event.target as HTMLElement;
    // A click on the dialog element itself is a click on the backdrop; a click on a link
    // navigates (possibly to the page already open, which would not change the path).
    if (target === event.currentTarget || target.closest('a[href]')) event.currentTarget.close();
  }

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        data-more-button="true"
        onClick={() => dialogRef.current?.showModal()}
        className={cx(
          'relative flex min-h-14 w-full flex-col items-center justify-center gap-0.5 px-1 text-[0.6875rem] font-medium leading-4',
          active ? 'text-violet' : 'text-slate',
        )}
      >
        {active ? <span aria-hidden="true" className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-violet" /> : null}
        <Icon name="more" size={22} />
        <span>More</span>
      </button>
      <dialog ref={dialogRef} className="sheet" aria-labelledby={titleId} onClick={onDialogClick}>
        <div className="flex max-h-[85dvh] flex-col">
          <div className="flex flex-none items-center justify-between border-b border-line py-1 pl-4 pr-1">
            <h2 id={titleId} className="text-lg font-semibold leading-6 text-ink">
              More
            </h2>
            <button
              type="button"
              aria-label="Close menu"
              onClick={() => dialogRef.current?.close()}
              className="flex size-11 items-center justify-center rounded-lg text-slate hover:bg-mist"
            >
              <Icon name="close" />
            </button>
          </div>
          <div className="pb-safe-6 overflow-y-auto overscroll-contain px-4 pt-4">{children}</div>
        </div>
      </dialog>
    </>
  );
}
