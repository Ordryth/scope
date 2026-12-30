import { pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { like } from 'drizzle-orm';
import type { Database } from './client.js';
import { apiKeys } from './schema.js';

const derive = promisify(pbkdf2);
const iterations = 600_000;

function seedKeyPrefix(token: string) {
  // The first eight characters after sk_test_ identify candidate verifiers.
  // Hex encoding makes the prefix literal in a SQL LIKE pattern.
  return 'seed-v1:' + Buffer.from(token.slice(8, 16), 'ascii').toString('hex') + ':';
}

/** Store a salted verifier for an operator-supplied development credential. */
export async function createSeedKeyVerifier(token: string) {
  const salt = randomBytes(16);
  const digest = await derive(token, salt, iterations, 32, 'sha256');
  return seedKeyPrefix(token) + salt.toString('hex') + ':' + digest.toString('hex');
}

export async function matchingSeedKeys(db: Pick<Database, 'select'>, token: string) {
  const prefix = seedKeyPrefix(token);
  const candidates = await db.select().from(apiKeys).where(like(apiKeys.keyHash, prefix + '%'));
  const matches: (typeof apiKeys.$inferSelect)[] = [];
  for (const row of candidates) {
    const parts = /^([0-9a-f]{32}):([0-9a-f]{64})$/.exec(row.keyHash.slice(prefix.length));
    if (!parts) continue;
    const actual = await derive(token, Buffer.from(parts[1]!, 'hex'), iterations, 32, 'sha256');
    if (timingSafeEqual(actual, Buffer.from(parts[2]!, 'hex'))) matches.push(row);
  }
  return matches;
}
