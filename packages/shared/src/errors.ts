/** Base error for failures reported by SCOPE infrastructure. */
export class ScopeError extends Error {
  override name = 'ScopeError';
}

/** A required configuration value is missing or invalid. */
export class ConfigurationError extends ScopeError {
  override name = 'ConfigurationError';
}
