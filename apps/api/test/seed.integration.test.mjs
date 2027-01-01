import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { apiKeys, createDatabase, organizations } from '@scope/db';
import { eq, inArray } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { buildServer } from '../dist/server.js';

const execute = promisify(execFile);
const seeder = fileURLToPath(new URL('../../../packages/db/dist/seed.js', import.meta.url));
// Keep this reseeding scenario separate from concurrently issued, hex-prefixed test keys.
const token = () => 'sk_test_seed_' + randomBytes(24).toString('hex');
const legacyDigest = key => createHash('sha256').update(key).digest('hex');

test.skipIf(!process.env.DATABASE_URL)('reseeding upgrades only the matching development key and preserves its access', async () => {
  const database = createDatabase(process.env.DATABASE_URL);
  const db = database.db;
  const app = buildServer(async () => {}, { db, queue: {} });
  const seed = key => execute(process.execPath, [seeder], {
    env: { ...process.env, SCOPE_SEED_API_KEY: key, NODE_ENV: 'test', SCOPE_OIDC_ISSUER: '' },
  });
  const request = (key, path) => app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer ' + key } });
  const createdOrgs = [];
  try {
    const [org] = await db.insert(organizations).values({ name: 'Existing seed workspace' }).returning();
    const orgId = org.id;
    createdOrgs.push(orgId);
    const oldKey = token();
    const issuedKey = token();
    const [legacy, issued] = await db.insert(apiKeys).values([
      { orgId, name: 'Local development', keyPrefix: 'sk_test_', keyHash: legacyDigest(oldKey), scopes: ['jobs:read'] },
      { orgId, name: 'Issued key', keyPrefix: issuedKey.slice(0, 10), keyHash: legacyDigest(issuedKey), scopes: ['*'] },
    ]).returning();

    const freshKey = token();
    await seed(freshKey);
    const firstUses = await Promise.all([request(freshKey, '/v1/me'), request(freshKey, '/v1/me')]);
    for (const login of firstUses) expect(login.statusCode).toBe(200);
    const newOrgId = firstUses[0].json().org.id.slice(4);
    createdOrgs.push(newOrgId);
    expect(newOrgId).not.toBe(orgId);
    expect(firstUses[1].json().org.id).toBe('org_' + newOrgId);

    await Promise.all([seed(oldKey), seed(oldKey)]);
    const logins = await Promise.all([request(oldKey, '/v1/me'), request(oldKey, '/v1/me')]);
    for (const login of logins) {
      expect(login.statusCode).toBe(200);
      expect(login.json().org.id).toBe('org_' + orgId);
    }
    const rows = () => db.select().from(apiKeys).where(eq(apiKeys.orgId, orgId));
    const upgraded = (await rows()).find(row => row.id === legacy.id);
    expect(upgraded.keyHash).toMatch(/^seed-v1:/);
    expect(upgraded.scopes).toEqual(['jobs:read']);
    await Promise.all([seed(oldKey), seed(issuedKey)]);
    expect((await request(issuedKey, '/v1/me')).statusCode).toBe(200);
    expect(await rows()).toEqual(expect.arrayContaining([upgraded, expect.objectContaining({ id: issued.id, keyHash: issued.keyHash })]));
    expect((await rows()).length).toBe(2);
    const identity = await request(oldKey, '/v1/me');
    expect(identity.statusCode).toBe(200);
    expect(identity.json().org.id).toBe('org_' + orgId);
    expect((await request(oldKey, '/v1/keys')).statusCode).toBe(403);
    expect((await request(oldKey.slice(0, 16) + 'x'.repeat(40), '/v1/me')).statusCode).toBe(401);
    await db.update(apiKeys).set({ expiresAt: new Date(0) }).where(eq(apiKeys.id, legacy.id));
    expect((await request(oldKey, '/v1/me')).statusCode).toBe(401);
    expect((await request(issuedKey, '/v1/me')).statusCode).toBe(200);

    await seed(issuedKey);
    await db.delete(apiKeys).where(eq(apiKeys.id, issued.id));
    expect((await request(issuedKey, '/v1/me')).statusCode).toBe(401);
  } finally {
    try {
      if (createdOrgs.length) {
        await db.delete(apiKeys).where(inArray(apiKeys.orgId, createdOrgs));
        await db.delete(organizations).where(inArray(organizations.id, createdOrgs));
      }
    } finally {
      await app.close();
      await database.close();
    }
  }
}, 30_000);
