import { ConfigurationError } from './errors.js';

/** Read a nonempty environment value or throw a ConfigurationError. */
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new ConfigurationError(`Missing environment variable ${name}`);
  return value;
}
