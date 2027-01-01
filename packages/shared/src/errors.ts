/** Base error for failures reported by SCOPE infrastructure. */
export class ScopeError extends Error {
  override name = 'ScopeError';
}

/** A required configuration value is missing or invalid. */
export class ConfigurationError extends ScopeError {
  override name = 'ConfigurationError';
}

export const errorStatus = {
  BAD_REQUEST: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  CONFLICT: 409, RATE_LIMITED: 429, INTERNAL_ERROR: 500, SERVICE_UNAVAILABLE: 503,
} as const;

/** Expected service failure suitable for returning to API clients. */
export class ApiError extends ScopeError {
  constructor(public readonly code: keyof typeof errorStatus, message: string,
    public readonly details: Record<string, unknown> = {}) { super(message); }
}
