import { createHash } from 'node:crypto';

/** Compute the indexed lookup value for an opaque API bearer token. */
export function apiKeyDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
