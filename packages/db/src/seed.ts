import { createHash } from 'node:crypto';
import { eq, notLike } from 'drizzle-orm';
import { createSeedKeyVerifier, matchingSeedKeys } from './seed-keys.js';
import { createDatabase } from './client.js';
import { apiKeys, gpuPrices, organizations } from './schema.js';

const rates = [
  { gpuType: 'l4', displayName: 'NVIDIA L4 24GB', vramGb: 24, hourlyCents: 70 },
  { gpuType: 'a10g', displayName: 'NVIDIA A10G 24GB', vramGb: 24, hourlyCents: 100 },
  { gpuType: 'a100-40gb', displayName: 'NVIDIA A100 40GB', vramGb: 40, hourlyCents: 350 },
  { gpuType: 'a100-80gb', displayName: 'NVIDIA A100 80GB', vramGb: 80, hourlyCents: 450 },
  { gpuType: 'h100', displayName: 'NVIDIA H100 80GB', vramGb: 80, hourlyCents: 800 },
];
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const key = process.env.SCOPE_SEED_API_KEY;
if (key && !/^sk_test_[A-Za-z0-9_-]{20,128}$/.test(key)) throw new Error('Invalid development key format');
if (key && (process.env.NODE_ENV === 'production' || process.env.SCOPE_OIDC_ISSUER)) {
  throw new Error('Development API keys can only be seeded in a local development workspace');
}
const database = createDatabase(url);
try {
  await database.db.transaction(async tx => {
    for (const rate of rates) {
      await tx.insert(gpuPrices).values(rate).onConflictDoUpdate({ target: gpuPrices.gpuType, set: rate });
    }
    if (key) {
      const seeded = await matchingSeedKeys(tx, key);
      if (seeded.length > 1) throw new Error('Multiple local seed records match this credential');
      if (seeded.length === 1) return;
      const [oldFormat] = await tx.select({ id: apiKeys.id }).from(apiKeys)
        .where(notLike(apiKeys.keyHash, 'seed-v1:%')).limit(1);
      if (oldFormat) {
        // Look up pre-existing credentials in their original index. All new writes use a salted verifier.
        const keyHash = createHash('sha256').update(key).digest('hex');
        const previous = await tx.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash)).limit(2);
        if (previous.length > 1) throw new Error('Multiple existing API keys match this credential');
        const [row] = previous;
        if (row) {
          if (!row.userId && row.name === 'Local development' && row.keyPrefix === 'sk_test_') {
            await tx.update(apiKeys).set({ keyHash: await createSeedKeyVerifier(key) }).where(eq(apiKeys.id, row.id));
          }
          return;
        }
      }
      const [org] = await tx.insert(organizations).values({ name: 'Local development' }).returning();
      await tx.insert(apiKeys).values({ orgId: org!.id, name: 'Local development', keyPrefix: 'sk_test_',
        keyHash: await createSeedKeyVerifier(key), scopes: ['*'] });
    }
  });
} finally { await database.close(); }
