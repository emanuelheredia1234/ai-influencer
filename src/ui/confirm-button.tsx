'use client';

import { useEffect, useId, useRef, useState, useTransition, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ActionResult } from '@/server/core/actions';
import { Button, type ButtonSize, type ButtonVariant } from './button';
import { Callout } from './callout';
import { cx } from './cx';
import type { IconName } from './icon';

export interface ConfirmButtonProps {
  /** Label of the button on the page, e.g. "Publish". */
  children: ReactNode;
  /** The question, naming the thing: "Publish this post to TikTok?" */
  title: string;
  /** What happens if they confirm, and whether it can be undone. */
  body?: ReactNode;
  /** The verb on the confirming button, e.g. "Publish now". Never just "OK". */
  confirmLabel: string;
  cancelLabel?: string;
  /**
   * What to run after confirming: a Server Action with its arguments already bound
   * (`revokeInvite.bind(null, id)`). When it answers `{ ok: false }` the message is shown in
   * the dialog and the dialog stays open; anything else closes it.
   */
  action: () => Promise<ActionResult<unknown> | void>;
  /** Look of the button on the page. Default `secondary`. */
  variant?: ButtonVariant;
  /** `danger` for something that destroys data, `primary` for something outward-facing. */
  confirmVariant?: 'primary' | 'danger';
  size?: ButtonSize;
  icon?: IconName;
  disabled?: boolean;
  /**
   * Why the button cannot be used right now (for example while the step it starts is being
   * made). Unlike `disabled`, the button stays focusable and says why (`aria-disabled`), so a
   * dialog that closes can give focus back to it.
   */
  unavailable?: string;
  className?: string;
}

/**
 * A button that asks before it acts. Use it for anything destructive (delete, revoke) or
 * outward-facing (publish, send, charge). Without JavaScript the button does nothing, which
 * is the safe failure for such actions.
 */
export function ConfirmButton({
  children,
  title,
  body,
  confirmLabel,
  cancelLabel = 'Cancel',
  action,
  variant = 'secondary',
  confirmVariant = 'primary',
  size,
  icon,
  disabled,
  unavailable,
  className,
}: ConfirmButtonProps) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const reasonId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (open && dialog && !dialog.open) dialog.showModal();
  }, [open]);

  function confirm() {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result && !result.ok) {
        setError(result.message);
        return;
      }
      dialogRef.current?.close();
    });
  }

  return (
    <>
      <Button
        variant={variant}
        size={size}
        icon={icon}
        disabled={disabled}
        className={cx(className, unavailable && 'cursor-not-allowed opacity-60')}
        aria-haspopup={unavailable ? undefined : 'dialog'}
        aria-disabled={unavailable ? true : undefined}
        aria-describedby={unavailable ? reasonId : undefined}
        onClick={() => {
          if (unavailable) return;
          setError(null);
          setOpen(true);
        }}
      >
        {children}
      </Button>
      {unavailable ? (
        <span id={reasonId} className="sr-only">
          {unavailable}
        </span>
      ) : null}
      {open
        ? createPortal(
            <dialog
              ref={dialogRef}
              className="modal"
              aria-labelledby={titleId}
              aria-describedby={body ? bodyId : undefined}
              onClose={() => setOpen(false)}
              onCancel={(event) => {
                // Do not let Escape close the dialog while the action is still running.
                if (pending) event.preventDefault();
              }}
            >
              <div className="p-5">
                <h2 id={titleId} className="text-lg font-semibold leading-6 text-ink">
                  {title}
                </h2>
                {body ? (
                  <div id={bodyId} className="mt-2 text-[0.9375rem] leading-6 text-slate">
                    {body}
                  </div>
                ) : null}
                {error ? <Callout tone="held" live="assertive" title={error} className="mt-4" /> : null}
                <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <Button variant="secondary" disabled={pending} onClick={() => dialogRef.current?.close()}>
                    {cancelLabel}
                  </Button>
                  <Button variant={confirmVariant} pending={pending} onClick={confirm} data-confirm="true">
                    {confirmLabel}
                  </Button>
                </div>
              </div>
            </dialog>,
            document.body,
          )
        : null}
    </>
  );
}
