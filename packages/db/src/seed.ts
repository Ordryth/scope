import { pbkdf2Sync } from 'node:crypto';
import { eq } from 'drizzle-orm';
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
      // Indexed lookup for a randomly generated bearer token, shared with API authentication.
      const keyHash = pbkdf2Sync(key, 'scope-seed-api-key', 310000, 32, 'sha256').toString('hex');
      const [existing] = await tx.select({ id: apiKeys.id }).from(apiKeys).where(eq(apiKeys.keyHash, keyHash));
      if (!existing) {
        const [org] = await tx.insert(organizations).values({ name: 'Local development' }).returning();
        await tx.insert(apiKeys).values({ orgId: org!.id, name: 'Local development', keyPrefix: 'sk_test_', keyHash, scopes: ['*'] });
      }
    }
  });
} finally { await database.close(); }
