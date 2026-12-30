import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { apiKeys, createDatabase, organizations } from '@scope/db';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { buildServer } from '../dist/server.js';

const execute = promisify(execFile);
const seeder = fileURLToPath(new URL('../../../packages/db/dist/seed.js', import.meta.url));
const token = () => 'sk_test_' + randomBytes(24).toString('hex');
const legacyDigest = key => createHash('sha256').update(key).digest('hex');

test.skipIf(!process.env.DATABASE_URL)('reseeding upgrades only the matching development key and preserves its access', async () => {
  const database = createDatabase(process.env.DATABASE_URL);
  const db = database.db;
  const app = buildServer(async () => {}, { db, queue: {} });
  const seed = key => execute(process.execPath, [seeder], {
    env: { ...process.env, SCOPE_SEED_API_KEY: key, NODE_ENV: 'test', SCOPE_OIDC_ISSUER: '' },
  });
  const request = (key, path) => app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + key } });
  let orgId;
  try {
    const [org] = await db.insert(organizations).values({ name: 'Existing seed workspace' }).returning();
    orgId = org.id;
    const oldKey = token();
    const issuedKey = token();
    const [legacy, issued] = await db.insert(apiKeys).values([
      { orgId, name: 'Local development', keyPrefix: 'sk_test_', keyHash: legacyDigest(oldKey), scopes: ['jobs:read'] },
      { orgId, name: 'Issued key', keyPrefix: issuedKey.slice(0, 10), keyHash: legacyDigest(issuedKey), scopes: ['*'] },
    ]).returning();

    await seed(oldKey);
    const rows = () => db.select().from(apiKeys).where(eq(apiKeys.orgId, orgId));
    const upgraded = (await rows()).find(row => row.id === legacy.id);
    expect(upgraded.keyHash).toMatch(/^seed-v1:/);
    expect(upgraded.scopes).toEqual(['jobs:read']);
    await Promise.all([seed(oldKey), seed(issuedKey)]);
    expect(await rows()).toEqual(expect.arrayContaining([upgraded, issued]));
    expect((await rows()).length).toBe(2);
    const identity = await request(oldKey, '/v1/me');
    expect(identity.statusCode).toBe(200);
    expect(identity.json().org.id).toBe('org_' + orgId);
    expect((await request(oldKey, '/v1/keys')).statusCode).toBe(403);
    expect((await request(oldKey.slice(0, 16) + 'x'.repeat(40), '/v1/me')).statusCode).toBe(401);
    await db.update(apiKeys).set({ expiresAt: new Date(0) }).where(eq(apiKeys.id, legacy.id));
    expect((await request(oldKey, '/v1/me')).statusCode).toBe(401);
    expect((await request(issuedKey, '/v1/me')).statusCode).toBe(200);
  } finally {
    try {
      if (orgId) {
        await db.delete(apiKeys).where(eq(apiKeys.orgId, orgId));
        await db.delete(organizations).where(eq(organizations.id, orgId));
      }
    } finally {
      await app.close();
      await database.close();
    }
  }
}, 30_000);
