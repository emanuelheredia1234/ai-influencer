'use client';

import { createContext, useContext } from 'react';
import type { ActionResult } from '@/server/core/actions';

/** What an ActionForm shares with the fields and buttons inside it. */
export interface FormState {
  /** True while the action is running. */
  pending: boolean;
  /** The last result of the action, or null before the first submit. */
  result: ActionResult<unknown> | null;
  /** Messages per field name, from a failed result. Empty when there are none. */
  fieldErrors: Record<string, string[]>;
}

export const FormStateContext = createContext<FormState | null>(null);

/** The state of the enclosing ActionForm, or null outside one. */
export function useFormState(): FormState | null {
  return useContext(FormStateContext);
}

/**
 * The last result of the enclosing ActionForm, typed. For a small client component that shows
 * what the action returned (a new link, a generated code) next to the form's fields.
 */
export function useActionResult<T>(): ActionResult<T> | null {
  return (useContext(FormStateContext)?.result ?? null) as ActionResult<T> | null;
}
