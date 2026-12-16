import Link from 'next/link';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';
import { Icon, Spinner, type IconName } from './icon';

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger';
export type ButtonSize = 'md' | 'sm';

const VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-violet text-white hover:bg-violet-deep active:bg-violet-deep',
  secondary: 'border border-slate/40 bg-white text-ink hover:bg-wash active:bg-wash',
  quiet: 'text-violet hover:bg-wash active:bg-wash',
  danger: 'bg-held text-white hover:bg-[#7f1616] active:bg-[#7f1616]',
};

// Both sizes keep a 44 px target on touch screens; `sm` is shorter only with a mouse.
const SIZE: Record<ButtonSize, string> = {
  md: 'min-h-11 px-4 text-[0.9375rem]',
  sm: 'min-h-11 px-3 text-sm pointer-fine:min-h-9',
};

/** Class list shared by every button-like control (Button, LinkButton, SubmitButton, ConfirmButton). */
export function buttonClass(opts: { variant?: ButtonVariant; size?: ButtonSize; block?: boolean; className?: string } = {}): string {
  return cx(
    'inline-flex select-none items-center justify-center gap-2 rounded-lg font-semibold leading-5 transition-colors',
    'disabled:opacity-60 aria-disabled:pointer-events-none aria-disabled:opacity-60',
    VARIANT[opts.variant ?? 'primary'],
    SIZE[opts.size ?? 'md'],
    opts.block && 'w-full',
    opts.className,
  );
}

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  children: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Full width (the default shape of a form's main button on a phone). */
  block?: boolean;
  /** Icon in front of the label. */
  icon?: IconName;
  /** Work is in progress: shows a spinner, disables the button and sets `aria-busy`. */
  pending?: boolean;
  /** Label while pending, e.g. "Saving…". Defaults to the normal label. */
  pendingLabel?: ReactNode;
}

/**
 * A button. `type` defaults to "button", so a button inside a form never submits it by
 * accident; pass `type="submit"` (or use SubmitButton inside an ActionForm).
 */
export function Button({
  children,
  variant,
  size,
  block,
  icon,
  pending = false,
  pendingLabel,
  className,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      className={buttonClass({ variant, size, block, className })}
    >
      {pending ? <Spinner /> : icon ? <Icon name={icon} size={18} /> : null}
      <span>{pending && pendingLabel ? pendingLabel : children}</span>
    </button>
  );
}

export interface LinkButtonProps {
  href: string;
  children: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  icon?: IconName;
  /** Open in a new tab and mark the link as leaving the app. */
  external?: boolean;
  className?: string;
  'aria-label'?: string;
}

/** A link that looks like a button. Use it for navigation; use Button for actions. */
export function LinkButton({ href, children, variant, size, block, icon, external, className, ...rest }: LinkButtonProps) {
  const classes = buttonClass({ variant, size, block, className });
  const content = (
    <>
      {icon ? <Icon name={icon} size={18} /> : null}
      <span>{children}</span>
      {external ? <Icon name="external" size={16} title="opens in a new tab" /> : null}
    </>
  );
  if (external) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={classes} {...rest}>
        {content}
      </a>
    );
  }
  return (
    <Link href={href} className={classes} {...rest}>
      {content}
    </Link>
  );
}
