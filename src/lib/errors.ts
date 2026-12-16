/**
 * Application errors. Anything a person can cause or must act on is an AppError with a stable
 * `code`; everything else is a bug and should surface as a 500.
 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: Record<string, unknown>;

  constructor(code: string, message: string, status = 400, detail?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('invalid', message, 400, detail);
  }
}

export class NotFoundError extends AppError {
  constructor(what = 'Record') {
    super('not_found', `${what} was not found.`, 404);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to do that.') {
    super('forbidden', message, 403);
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = 'Sign in to continue.') {
    super('unauthenticated', message, 401);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('conflict', message, 409, detail);
  }
}

/**
 * An expected business stop: the action is valid but a rule holds it (budget, rights, an
 * unapproved claim, a pause, a price conflict). `code` says which rule.
 */
export class BlockedError extends AppError {
  constructor(code: BlockCode | (string & {}), message: string, detail?: Record<string, unknown>) {
    super(code, message, 422, detail);
  }
}

export type BlockCode =
  | 'held'
  | 'paused'
  | 'budget_hold'
  | 'missing_rights'
  | 'claim_not_approved'
  | 'price_suppressed'
  | 'not_approved'
  | 'approval_expired'
  | 'asset_not_public'
  | 'invalid_destination'
  | 'access_not_proven'
  | 'feed_missing'
  | 'provider_unavailable'
  | 'demo_only';

/** Raised when one database scope is opened inside another (see ARCHITECTURE §4). */
export class NestedScopeError extends Error {
  constructor(outer: string, inner: string) {
    super(`Cannot open a ${inner} database scope inside a ${outer} scope.`);
    this.name = 'NestedScopeError';
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** Postgres unique-violation check that works for both node-postgres and PGlite errors. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 4 && e && typeof e === 'object'; depth++) {
    const rec = e as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (rec.code === '23505') {
      return constraint ? rec.constraint === constraint : true;
    }
    e = rec.cause;
  }
  return false;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}
