import { createHash, randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import Fastify from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { browserSessions, createDatabase, marketplaceQuotes, organizations, users } from '@scope/db';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerMarketplace } from '../dist/routes/marketplace.js';

test.skipIf(!process.env.DATABASE_URL)('marketplace isolates quotes and dispatches the selected offer at the quoted rate', async () => {
  const app = Fastify();
  const database = createDatabase(process.env.DATABASE_URL);
  const db = database.db;
  const origin = 'https://scope.example.test';
  vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://identity.example.test');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  const orgs = [], members = [];
  const ids = { runpod: randomUUID(), aws: randomUUID(), desktop: randomUUID() };
  let fail = false;
  const make = (id, provider, region, gpu, instanceType, vramGb, cards, hourlyUsd, availability, launch) => ({
    id: createHash('sha256').update(id).digest('hex'),
    provider, region, gpu, instanceType, vramGb, cards, hourlyUsd, availability, launch,
  });
  const pod = { ...make('pod', 'runpod', 'US-KS-2', 'NVIDIA A100-SXM4-80GB', 'A100 SXM', 80, 1, 1.2, 'available', 'runpod'),
    accessModes: ['desktop', 'ssh', 'jupyter'] };
  const soldOut = make('sold', 'runpod', 'EU-RO-1', 'NVIDIA A100 80GB', 'A100 SXM', 80, 1, 0.5, 'sold-out', null);
  const ec2 = make('aws', 'aws', 'us-east-1', 'A100-80GB', 'p4de.24xlarge', 80, 1, 1.5, 'available', 'aws');
  const otherSize = make('multi', 'aws', 'us-east-1', 'A100-80GB × 8', 'p4de.24xlarge', 80, 8, 8, 'available', 'aws');
  const desktop = { ...make('desk', 'gcp', 'us-central1', 'l4', 'g2-standard-4', 24, 1, 0.9, 'limited', 'desktop'), template: 'base' };
  const podLoad = vi.fn(async () => {
    if (fail) throw Error('Provider down');
    return [pod, soldOut];
  });
  const sources = async (_db, user) => user.id === members[0] ? [
    { id: 'notebook:' + ids.runpod, connectionId: ids.runpod, name: 'Runpod', provider: 'runpod', version: '1', load: podLoad },
    { id: 'notebook:' + ids.aws, connectionId: ids.aws, name: 'AWS', provider: 'aws', version: '1', load: async () => [ec2, otherSize] },
    { id: 'pool:' + ids.desktop, connectionId: ids.desktop, name: 'GCP', provider: 'gcp', version: '1', load: async () => [desktop] },
  ] : [];
  const start = Object.fromEntries(['runpod', 'aws', 'desktop'].map(provider => [
    provider, vi.fn(async (_request, reply) => reply.code(202).send({ launched: provider })),
  ]));
  registerErrors(app);
  registerMarketplace(app, db, start, sources);

  async function member() {
    const [org] = await db.insert(organizations).values({ name: 'Marketplace test' }).returning();
    orgs.push(org.id);
    const [user] = await db.insert(users).values({ orgId: org.id, email: randomUUID() + '@example.test' }).returning();
    members.push(user.id);
    const token = randomBytes(24).toString('hex');
    await db.insert(browserSessions).values({
      userId: user.id, digest: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 600_000),
    });
    return '__Host-scope-session=' + token;
  }
  const call = (method, path, cookie, payload) => app.inject({
    method, url: '/marketplace' + path, headers: { origin, ...(cookie && { cookie }) }, payload,
  });
  try {
    const owner = await member(), other = await member();
    expect((await call('GET', '')).statusCode).toBe(401);
    expect((await call('GET', '', other)).json().connectedProviders).toEqual([]);
    const market = (await call('GET', '', owner)).json();
    expect(market.groups.map(group => group.vramGb)).toEqual([24, 80]);
    const comparison = market.groups[1].options;
    expect(comparison.find(row => row.id === pod.id)).toMatchObject({ best: true, savingsPercent: 20 });
    expect(comparison.find(row => row.id === soldOut.id)).toMatchObject({ best: false, savingsPercent: null });
    expect(comparison.find(row => row.id === otherSize.id)).toMatchObject({ savingsPercent: null });
    expect((await call('GET', '?sort=vram&minVram=24', owner)).json().groups[0].vramGb).toBe(80);
    expect((await call('GET', '?provider=runpod&available=true&gpu=a10080gb-80', owner)).json().groups[0].options)
      .toMatchObject([{ id: pod.id, savingsPercent: null }]);
    expect(podLoad).toHaveBeenCalledTimes(1);
    expect((await call('POST', '/start', other, { offerId: pod.id, maxHourlyUsd: 1.2 })).statusCode).toBe(404);
    expect((await call('POST', '/start', owner, { offerId: pod.id, maxHourlyUsd: 1 })).statusCode).toBe(409);
    expect((await call('POST', '/start', owner, { offerId: pod.id, maxHourlyUsd: 2 })).statusCode).toBe(202);
    expect(start.runpod.mock.calls[0][2]).toEqual({
      connectionId: ids.runpod, gpuId: pod.instanceType, maxHourlyUsd: 1.2, location: 'US-KS-2',
    });
    const launchWorkbench = accessMode => app.inject({
      method: 'POST', url: '/sessions/start', headers: { origin, cookie: owner },
      payload: { offerId: pod.id, maxHourlyUsd: 1.2, ...(accessMode && { accessMode }) },
    });
    expect((await launchWorkbench()).statusCode).toBe(400);
    expect((await launchWorkbench('desktop')).statusCode).toBe(202);
    expect(start.runpod.mock.calls[1][2]).toMatchObject({ accessMode: 'desktop' });
    expect((await call('POST', '/start', owner, { offerId: desktop.id, maxHourlyUsd: 0.9 })).statusCode).toBe(202);
    expect(start.desktop.mock.calls[0][2]).toMatchObject({ connectionId: ids.desktop, maxHours: 1, templateId: 'base' });
    expect(start.desktop.mock.calls[0][3]).toBe(1);
    fail = true;
    const stale = (await call('GET', '?refresh=true', owner)).json();
    expect(stale.connections.find(connection => connection.provider === 'runpod').issue).toBeTruthy();
    expect(stale.groups.flatMap(group => group.options).find(option => option.id === pod.id)).toMatchObject({
      stale: true, best: false, savingsPercent: null,
    });
    await db.update(marketplaceQuotes).set({ updatedAt: new Date(Date.now() - 600_000) })
      .where(eq(marketplaceQuotes.userId, members[0]));
    expect((await call('POST', '/start', owner, { offerId: pod.id, maxHourlyUsd: 1.2 })).statusCode).toBe(409);
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    if (members.length) {
      await db.delete(browserSessions).where(inArray(browserSessions.userId, members));
      await db.delete(users).where(inArray(users.id, members));
    }
    if (orgs.length) await db.delete(organizations).where(inArray(organizations.id, orgs));
    await database.close();
  }
});
