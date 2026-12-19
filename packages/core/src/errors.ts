export type ErrorCode =
  | 'UNAUTHENTICATED'
  | 'MFA_REQUIRED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'CAPACITY'
  | 'CONSENT_REQUIRED'
  | 'POLICY'
  | 'INTERNAL';

const HTTP: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  MFA_REQUIRED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION: 400,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  CAPACITY: 409,
  CONSENT_REQUIRED: 403,
  POLICY: 403,
  INTERNAL: 500,
};

/** Domain error. `code` is stable and mapped to i18n keys `errors.<code>` in the UI. */
export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message?: string,
    public details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = 'AppError';
  }
  get status(): number {
    return HTTP[this.code];
  }
  toJSON() {
    return { error: { code: this.code, message: this.message, details: this.details ?? null } };
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;
