'use client';

import { startTransition, useActionState, useEffect, useMemo, useRef, type FormEvent, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import type { ActionResult } from '@/server/core/actions';
import { Button, type ButtonSize, type ButtonVariant } from './button';
import { Callout } from './callout';
import { cx } from './cx';
import { FormStateContext, useFormState, type FormState } from './form-context';
import type { IconName } from './icon';

/** The shape of a Server Action an ActionForm can drive (what `useActionState` calls). */
export type FormAction<T> = (previous: ActionResult<T> | null, formData: FormData) => Promise<ActionResult<T>>;

export interface ActionFormProps<T> {
  /** A Server Action written with `runAction`: `(previous, formData) => Promise<ActionResult<T>>`. */
  action: FormAction<T>;
  /** Fields and a SubmitButton. */
  children: ReactNode;
  /** Shown after the action succeeds. Leave it out when the action redirects. */
  successMessage?: ReactNode;
  /** Clear the fields after a success (for "add another" forms). */
  resetOnSuccess?: boolean;
  /** A result to start from. Tests use it; pages rarely need it. */
  initialResult?: ActionResult<T> | null;
  /** Classes for the `<form>`. Default: fields stacked with a 1 rem gap. */
  className?: string;
  id?: string;
  'aria-label'?: string;
}

/**
 * A form bound to a Server Action.
 *
 * - While the action runs, the SubmitButton inside shows a spinner and cannot be pressed twice.
 * - A failed result shows its message above the fields, and each `fieldErrors` entry under
 *   the field with that name. Focus moves to the first field with an error.
 * - What the person typed stays in the fields after a failure.
 * - It still submits before JavaScript has loaded (the browser posts the form to the action).
 */
export function ActionForm<T = unknown>({
  action,
  children,
  successMessage,
  resetOnSuccess = false,
  initialResult = null,
  className,
  ...rest
}: ActionFormProps<T>) {
  const [result, dispatch, pending] = useActionState<ActionResult<T> | null, FormData>(action, initialResult);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!result || !formRef.current) return;
    if (result.ok) {
      if (resetOnSuccess) formRef.current.reset();
      return;
    }
    formRef.current.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [result, resetOnSuccess]);

  const state = useMemo<FormState>(
    () => ({ pending, result, fieldErrors: result && !result.ok && result.fieldErrors ? result.fieldErrors : {} }),
    [pending, result],
  );

  // Dispatching by hand (instead of letting the browser run `action`) keeps the typed values
  // in place: React resets a form after its action finishes, which would wipe them on an error.
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(event.currentTarget, submitter);
    startTransition(() => dispatch(data));
  }

  return (
    <form {...rest} ref={formRef} action={dispatch} onSubmit={onSubmit} className={cx(className ?? 'flex flex-col gap-4')}>
      <FormStateContext.Provider value={state}>
        {result && !result.ok ? (
          <div data-form-error={result.code}>
            <Callout tone="held" live="assertive" title={result.message} />
          </div>
        ) : null}
        {result?.ok && successMessage ? (
          <div data-form-success="true">
            <Callout tone="success" live="polite" title={successMessage} />
          </div>
        ) : null}
        {children}
      </FormStateContext.Provider>
    </form>
  );
}

export interface SubmitButtonProps {
  children: ReactNode;
  /** Label while the action runs, e.g. "Saving…". */
  pendingLabel?: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  icon?: IconName;
  /** Sent with the form when this button submits it, to tell two buttons apart. */
  name?: string;
  value?: string;
  disabled?: boolean;
  className?: string;
}

/**
 * The submit button of a form. Pending while the enclosing ActionForm's action runs; inside a
 * plain `<form action={serverAction}>` it follows that form instead.
 */
export function SubmitButton({ children, pendingLabel, ...rest }: SubmitButtonProps) {
  const form = useFormState();
  const status = useFormStatus();
  const pending = Boolean(form?.pending) || status.pending;
  return (
    <Button {...rest} type="submit" pending={pending} pendingLabel={pendingLabel}>
      {children}
    </Button>
  );
}
