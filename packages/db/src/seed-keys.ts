import { pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, inArray, isNull, like, or, sql } from 'drizzle-orm';
import type { Database } from './client.js';
import { apiKeys, localSeedEnrollments, organizations } from './schema.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
const derive = promisify(pbkdf2);
const iterations = 600_000;

function seedKeyPrefix(token: string) {
  // Hex encoding keeps the public selector literal in a SQL LIKE pattern.
  return 'seed-v1:' + Buffer.from(token.slice(8, 16), 'ascii').toString('hex') + ':';
}

async function createVerifier(token: string) {
  const salt = randomBytes(16);
  const hash = await derive(token, salt, iterations, 32, 'sha256');
  return seedKeyPrefix(token) + salt.toString('hex') + ':' + hash.toString('hex');
}

async function verifies(token: string, record: string) {
  const parts = /^([0-9a-f]{32}):([0-9a-f]{64})$/.exec(record.slice(seedKeyPrefix(token).length));
  if (!parts) return false;
  const actual = await derive(token, Buffer.from(parts[1]!, 'hex'), iterations, 32, 'sha256');
  return timingSafeEqual(actual, Buffer.from(parts[2]!, 'hex'));
}

async function matchingKeys(db: Pick<Database, 'select'>, token: string) {
  const candidates = await db.select().from(apiKeys).where(like(apiKeys.keyHash, seedKeyPrefix(token) + '%'));
  const matches: (typeof apiKeys.$inferSelect)[] = [];
  for (const row of candidates) if (await verifies(token, row.keyHash)) matches.push(row);
  return matches;
}

async function enrollment(db: Pick<Database, 'select'>, token: string) {
  const candidates = await db.select().from(localSeedEnrollments)
    .where(like(localSeedEnrollments.verifier, seedKeyPrefix(token) + '%'));
  for (const row of candidates) if (await verifies(token, row.verifier)) return row;
}

async function createWorkspace(tx: Transaction, verifier: string) {
  const [org] = await tx.insert(organizations).values({ name: 'Local development' }).returning();
  return tx.insert(apiKeys).values({ orgId: org!.id, name: 'Local development',
    keyPrefix: 'sk_test_', keyHash: verifier, scopes: ['*'] }).returning();
}

/** Called inside the seed transaction, after the pricing upserts serialize seed runs. */
export async function seedDevelopmentKey(tx: Transaction, token: string) {
  if ((await matchingKeys(tx, token)).length || await enrollment(tx, token)) return;
  const verifier = await createVerifier(token);
  const candidates = await tx.select({ id: apiKeys.id }).from(apiKeys).where(and(
    sql`${apiKeys.keyHash} ~ '^[0-9a-f]{64}$'`,
    or(isNull(apiKeys.keyPrefix), inArray(apiKeys.keyPrefix, ['sk_test_', token.slice(0, 10)])),
  ));
  if (candidates.length) {
    // Only authentication can establish which workspace owns an old-format bearer.
    await tx.insert(localSeedEnrollments).values({ verifier, candidateIds: candidates.map(row => row.id) });
  } else {
    await createWorkspace(tx, verifier);
  }
}

/** Resolve a seed during local authentication. undefined delegates to the regular indexed lookup. */
export async function resolveLocalSeed(db: Database, token: string, indexedDigest: string) {
  const pending = await enrollment(db, token);
  if (!pending) {
    const keys = await matchingKeys(db, token);
    return keys.length ? keys : undefined;
  }
  return db.transaction(async tx => {
    // DELETE ... RETURNING permits one claimant; concurrent callers observe its committed result.
    const [claimed] = await tx.delete(localSeedEnrollments)
      .where(eq(localSeedEnrollments.verifier, pending.verifier)).returning();
    const indexed = await tx.select().from(apiKeys).where(eq(apiKeys.keyHash, indexedDigest)).limit(2).for('update');
    if (indexed.length) {
      const [key] = indexed;
      if (claimed && indexed.length === 1 && !key!.userId && key!.name === 'Local development' && key!.keyPrefix === 'sk_test_') {
        return tx.update(apiKeys).set({ keyHash: claimed.verifier }).where(eq(apiKeys.id, key!.id)).returning();
      }
      return indexed;
    }
    const keys = await matchingKeys(tx, token);
    if (!claimed || keys.length) return keys;
    const remaining = await tx.select({ id: apiKeys.id }).from(apiKeys)
      .where(inArray(apiKeys.id, claimed.candidateIds)).for('share');
    // A candidate was revoked after seeding. Require a fresh seed to authorize a new workspace.
    if (remaining.length !== claimed.candidateIds.length) return [];
    return createWorkspace(tx, claimed.verifier);
  });
}
