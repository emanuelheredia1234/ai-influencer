import { AppError } from '@/lib/errors';

/**
 * Why a model call failed. Stable codes: callers branch on these, never on messages.
 *
 * - `invalid_output`: the answer was not JSON or did not match the schema, twice.
 * - `refused`: the model or the provider's safety filter declined.
 * - `truncated`: the answer hit the output-token cap.
 * - `rate_limited`: 429 after one retry.
 * - `unavailable`: 5xx, overload, timeout or network failure after one retry.
 * - `auth`: the key was rejected.
 * - `no_credit`: the provider account has no credit (Gemini 402, Anthropic billing_error).
 * - `cancelled`: the caller's AbortSignal fired.
 * - `no_simulator`: no simulator handler is registered for this purpose.
 * - `bad_request`: the provider rejected the request shape (our bug or an unsupported schema).
 */
export type LlmErrorCode =
  | 'invalid_output'
  | 'refused'
  | 'truncated'
  | 'rate_limited'
  | 'unavailable'
  | 'auth'
  | 'no_credit'
  | 'cancelled'
  | 'no_simulator'
  | 'bad_request';

export type LlmProviderId = 'anthropic' | 'gemini' | 'simulator';

const HTTP_STATUS: Record<LlmErrorCode, number> = {
  invalid_output: 502,
  refused: 422,
  truncated: 502,
  rate_limited: 429,
  unavailable: 503,
  auth: 502,
  no_credit: 502,
  cancelled: 499,
  no_simulator: 500,
  bad_request: 502,
};

export interface LlmErrorOptions {
  /** HTTP status the provider answered with, when there was one. */
  providerStatus?: number | null;
  requestId?: string | null;
  cause?: unknown;
}

/**
 * A failed model call. Messages are written by this module (never copied from a provider's
 * error body, which is untrusted text) and contain no credential.
 */
export class LlmError extends AppError {
  declare readonly code: LlmErrorCode;
  readonly provider: LlmProviderId;
  readonly providerStatus: number | null;
  readonly requestId: string | null;
  /** True for the codes a later attempt can fix on its own (rate limit, outage). */
  readonly retryable: boolean;

  constructor(provider: LlmProviderId, code: LlmErrorCode, message: string, opts: LlmErrorOptions = {}) {
    super(code, message, HTTP_STATUS[code], { provider, providerStatus: opts.providerStatus ?? null });
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
    this.provider = provider;
    this.providerStatus = opts.providerStatus ?? null;
    this.requestId = opts.requestId ?? null;
    this.retryable = code === 'rate_limited' || code === 'unavailable';
  }
}

export function isLlmError(error: unknown): error is LlmError {
  return error instanceof LlmError;
}
