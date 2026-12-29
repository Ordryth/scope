import { ConfigurationError } from './errors.js';

/** Read a nonempty environment value or throw a ConfigurationError. */
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new ConfigurationError(`Missing environment variable ${name}`);
  return value;
}

/** Convert a validated deployment name to a path-safe slug. */
export function slugify(name: string) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Extract the UUID from a validated prefixed ID. */
export function uuidPart(id: string) { return id.slice(id.indexOf('_') + 1); }
