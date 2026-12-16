'use client';

import { useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { minorUnitDigits } from '@/lib/money';
import { cx } from './cx';
import { useFormState } from './form-context';

/*
 * Form fields. Each one draws its label, an optional hint and an error message, and wires
 * them to the control (`for`/`id`, `aria-describedby`, `aria-invalid`).
 *
 * Inside an ActionForm a field finds its own error: when the action answers with
 * `fieldErrors: { email: ['…'] }`, the field named `email` shows that message. Outside an
 * ActionForm, pass `error` yourself.
 *
 * These are client components only because they read that form state; they hold no state of
 * their own and can be rendered from server components.
 */

export interface FieldBaseProps {
  /** Form field name; also the key looked up in the action's `fieldErrors`. */
  name: string;
  /** Visible label. Every field has one. */
  label: ReactNode;
  /** Help text under the label: format, limits, what the value is used for. */
  hint?: ReactNode;
  /** Error message. Overrides the one from the enclosing ActionForm. */
  error?: string | null;
  /** Marks the label "(optional)". Required fields use the native `required` attribute. */
  optional?: boolean;
  /** Fixed id. By default one is generated. */
  id?: string;
  /** Classes for the wrapper (width, margin). */
  className?: string;
}

interface Wiring {
  id: string;
  hintId: string | undefined;
  errorId: string | undefined;
  message: string | null;
  control: { id: string; name: string; 'aria-invalid': true | undefined; 'aria-describedby': string | undefined };
}

function useFieldWiring({ name, hint, error, id }: Pick<FieldBaseProps, 'name' | 'hint' | 'error' | 'id'>): Wiring {
  const generated = useId();
  const form = useFormState();
  const fieldId = id ?? `field-${generated}`;
  const message = error ?? form?.fieldErrors[name]?.[0] ?? null;
  const hintId = hint ? `${fieldId}-hint` : undefined;
  const errorId = message ? `${fieldId}-error` : undefined;
  return {
    id: fieldId,
    hintId,
    errorId,
    message,
    control: {
      id: fieldId,
      name,
      'aria-invalid': message ? true : undefined,
      'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
    },
  };
}

function OptionalMark({ optional }: { optional?: boolean }) {
  return optional ? <span className="font-normal text-slate"> (optional)</span> : null;
}

function FieldHint({ wiring, hint }: { wiring: Wiring; hint?: ReactNode }) {
  return hint ? (
    <p id={wiring.hintId} className="mt-0.5 text-sm leading-5 text-slate">
      {hint}
    </p>
  ) : null;
}

function FieldError({ wiring }: { wiring: Wiring }) {
  return wiring.message ? (
    <p id={wiring.errorId} data-field-error={wiring.control.name} className="mt-1.5 text-sm font-medium leading-5 text-held">
      {wiring.message}
    </p>
  ) : null;
}

/** Label, hint, the control, then the error: the order they are read in. */
function FieldShell({
  wiring,
  label,
  hint,
  optional,
  className,
  children,
}: {
  wiring: Wiring;
  label: ReactNode;
  hint?: ReactNode;
  optional?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={className}>
      <label htmlFor={wiring.id} className="block text-sm font-semibold leading-5 text-ink">
        {label}
        <OptionalMark optional={optional} />
      </label>
      <FieldHint wiring={wiring} hint={hint} />
      <div className="mt-1.5">{children}</div>
      <FieldError wiring={wiring} />
    </div>
  );
}

const CONTROL =
  'block w-full min-h-11 rounded-lg border bg-white px-3 py-2 text-ink placeholder:text-slate/70 disabled:bg-mist disabled:text-slate [&[readonly]]:bg-mist';

function controlClass(invalid: boolean, extra?: string): string {
  return cx(CONTROL, invalid ? 'border-held' : 'border-slate/70', extra);
}

type InputRest = Omit<InputHTMLAttributes<HTMLInputElement>, 'name' | 'id' | 'className' | 'children'>;

export interface TextFieldProps extends FieldBaseProps, InputRest {}

/** A one-line text input. `type` may be text (default), email, password, url, tel, number, date … */
export function TextField({ name, label, hint, error, optional, id, className, type = 'text', ...rest }: TextFieldProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  return (
    <FieldShell wiring={wiring} label={label} hint={hint} optional={optional} className={className}>
      <input {...rest} {...wiring.control} type={type} className={controlClass(Boolean(wiring.message))} />
    </FieldShell>
  );
}

type TextAreaRest = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'name' | 'id' | 'className' | 'children'>;

export interface TextAreaProps extends FieldBaseProps, TextAreaRest {}

/** A multi-line text input. Default four rows. */
export function TextArea({ name, label, hint, error, optional, id, className, rows = 4, ...rest }: TextAreaProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  return (
    <FieldShell wiring={wiring} label={label} hint={hint} optional={optional} className={className}>
      <textarea {...rest} {...wiring.control} rows={rows} className={controlClass(Boolean(wiring.message), 'leading-6')} />
    </FieldShell>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

type SelectRest = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'name' | 'id' | 'className'>;

export interface SelectProps extends FieldBaseProps, SelectRest {
  /** The choices. Alternatively pass `<option>` elements as children. */
  options?: SelectOption[];
  /** First, unselectable entry such as "Choose a channel". */
  placeholder?: string;
}

/** A native select: the platform's own picker on a phone. */
export function Select({ name, label, hint, error, optional, id, className, options, placeholder, children, ...rest }: SelectProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  const withPlaceholder = placeholder !== undefined && rest.defaultValue === undefined && rest.value === undefined;
  return (
    <FieldShell wiring={wiring} label={label} hint={hint} optional={optional} className={className}>
      <select {...rest} {...wiring.control} defaultValue={withPlaceholder ? '' : rest.defaultValue} className={controlClass(Boolean(wiring.message), 'pr-8')}>
        {placeholder !== undefined ? (
          <option value="" disabled>
            {placeholder}
          </option>
        ) : null}
        {options?.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
        {children}
      </select>
    </FieldShell>
  );
}

type CheckboxRest = Omit<InputHTMLAttributes<HTMLInputElement>, 'name' | 'id' | 'className' | 'type' | 'children'>;

export interface CheckboxProps extends FieldBaseProps, CheckboxRest {}

/** A checkbox with its label beside it. The whole row is the 44 px touch target. */
export function Checkbox({ name, label, hint, error, optional, id, className, ...rest }: CheckboxProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  return (
    <div className={className}>
      <label htmlFor={wiring.id} className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5">
        <input {...rest} {...wiring.control} type="checkbox" className="mt-0.5 size-5 flex-none rounded border-slate/70 accent-violet" />
        <span className="text-[0.9375rem] font-medium leading-6 text-ink">
          {label}
          <OptionalMark optional={optional} />
        </span>
      </label>
      <div className="-mt-1.5 pl-8">
        <FieldHint wiring={wiring} hint={hint} />
        <FieldError wiring={wiring} />
      </div>
    </div>
  );
}

/** `1200` minor units of USD → `"12.00"`: the plain text a MoneyField starts with. */
export function minorToInputValue(minor: number | null | undefined, currency = 'USD'): string {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return '';
  const digits = minorUnitDigits(currency);
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(minor));
  if (digits === 0) return `${sign}${abs}`;
  const unit = 10 ** digits;
  return `${sign}${Math.trunc(abs / unit)}.${String(abs % unit).padStart(digits, '0')}`;
}

type MoneyRest = Omit<InputHTMLAttributes<HTMLInputElement>, 'name' | 'id' | 'className' | 'type' | 'defaultValue' | 'children'>;

export interface MoneyFieldProps extends FieldBaseProps, MoneyRest {
  /** ISO 4217 code shown in front of the input. Default USD. */
  currency?: string;
  /** Starting amount in integer minor units. */
  defaultMinor?: number | null;
}

/**
 * An amount of money. It submits what the person typed ("12", "12.50") as text under `name`;
 * the server action turns that into integer minor units with `parseMoney` from
 * `@/lib/money`. No float ever leaves the form.
 */
export function MoneyField({ name, label, hint, error, optional, id, className, currency = 'USD', defaultMinor, ...rest }: MoneyFieldProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  const code = currency.toUpperCase();
  return (
    <FieldShell wiring={wiring} label={label} hint={hint} optional={optional} className={className}>
      <div className="relative">
        <span aria-hidden="true" className="eyebrow pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate">
          {code}
        </span>
        <input
          {...rest}
          {...wiring.control}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={minorToInputValue(defaultMinor, code)}
          aria-label={typeof label === 'string' ? `${label} (${code})` : undefined}
          className={controlClass(Boolean(wiring.message), 'num pl-14')}
        />
      </div>
    </FieldShell>
  );
}

type FileRest = Omit<InputHTMLAttributes<HTMLInputElement>, 'name' | 'id' | 'className' | 'type' | 'children'>;

export interface FileFieldProps extends FieldBaseProps, FileRest {}

/**
 * A file picker. Say the accepted types and the size limit in `hint`. Server Actions accept
 * small bodies only, so real uploads post to a route handler (`/api/uploads`), not to an action.
 */
export function FileField({ name, label, hint, error, optional, id, className, ...rest }: FileFieldProps) {
  const wiring = useFieldWiring({ name, hint, error, id });
  return (
    <FieldShell wiring={wiring} label={label} hint={hint} optional={optional} className={className}>
      <input
        {...rest}
        {...wiring.control}
        type="file"
        className={cx(
          'block w-full min-h-11 rounded-lg border bg-white text-sm text-slate',
          'file:mr-3 file:min-h-11 file:cursor-pointer file:border-0 file:bg-wash file:px-4 file:font-semibold file:text-violet',
          wiring.message ? 'border-held' : 'border-slate/70',
        )}
      />
    </FieldShell>
  );
}
