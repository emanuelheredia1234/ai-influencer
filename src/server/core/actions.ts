import { z } from 'zod';
import { ValidationError, isAppError } from '@/lib/errors';

/** What every Server Action returns. Expected failures are values, not exceptions. */
export type ActionResult<T = void> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; fieldErrors?: Record<string, string[]> };

/**
 * Next signals `redirect()`, `notFound()` and similar by throwing an error with a `digest`.
 * Those must travel up to the framework untouched.
 */
export function isNextControlFlowError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const digest = (error as { digest?: unknown }).digest;
  return (
    typeof digest === 'string' &&
    (digest.startsWith('NEXT_') || digest === 'DYNAMIC_SERVER_USAGE' || digest === 'BAILOUT_TO_CLIENT_SIDE_RENDERING')
  );
}

function fieldErrorsOf(detail: Record<string, unknown> | undefined): Record<string, string[]> | undefined {
  const raw = detail?.fieldErrors;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: Record<string, string[]> = {};
  for (const [field, messages] of Object.entries(raw)) {
    if (Array.isArray(messages) && messages.length > 0) out[field] = messages.map(String);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Run the body of a Server Action. An AppError (validation, permission, a business hold)
 * becomes `{ ok: false, code, message }` for the form to show. Next's control-flow errors and
 * anything unexpected are rethrown: a bug should surface as an error, not as a form message.
 */
export async function runAction<T>(handler: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await handler() };
  } catch (error) {
    if (isNextControlFlowError(error)) throw error;
    if (isAppError(error)) {
      const fieldErrors = fieldErrorsOf(error.detail);
      return { ok: false, code: error.code, message: error.message, ...(fieldErrors ? { fieldErrors } : {}) };
    }
    throw error;
  }
}

/**
 * FormData as a plain object: a repeated name (or one ending in `[]`) becomes an array, and
 * a blank text field counts as not given, so optional fields behave as optional.
 */
export function formDataToObject(formData: FormData): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const rawName of new Set(formData.keys())) {
    // Next adds its own bookkeeping fields to action submissions.
    if (rawName.startsWith('$ACTION_')) continue;
    const isList = rawName.endsWith('[]');
    const name = isList ? rawName.slice(0, -2) : rawName;
    const values = formData
      .getAll(rawName)
      .filter((value) => (typeof value === 'string' ? value.trim() !== '' : value.size > 0 || value.name !== ''));
    if (isList || values.length > 1) out[name] = values;
    else if (values.length === 1) out[name] = values[0];
  }
  return out;
}

/** Validate a submitted form against a zod schema, or throw a ValidationError with field messages. */
export function parseForm<S extends z.ZodType>(schema: S, formData: FormData): z.output<S> {
  const result = schema.safeParse(formDataToObject(formData));
  if (result.success) return result.data;
  const first = result.error.issues[0];
  throw new ValidationError(first?.message ?? 'Check the form and try again.', {
    fieldErrors: z.flattenError(result.error).fieldErrors,
  });
}
