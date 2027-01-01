import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import Fastify from 'fastify';
import { inArray, eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { browserSessions, cloudConnections, createDatabase, organizations, sshWorkstations, users } from '@scope/db';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerMarketplace } from '../dist/routes/marketplace.js';
import { registerRunnerProtocol } from '../dist/routes/runner.js';
import { registerSessions } from '../dist/routes/sessions.js';
import { sshWorkstationHandlers } from '../dist/routes/ssh-workstations.js';

test.skipIf(!process.env.DATABASE_URL)('a paired launcher uses the owner’s public key and confirms cleanup via its runner', async () => {
  const db = createDatabase(process.env.DATABASE_URL);
  const app = Fastify();
  const origin = 'https://scope.example.test';
  vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://login.example.test');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  const orgs = [], actors = [];
  const digest = value => createHash('sha256').update(value).digest('hex');
  const field = value => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(value.length);
    return Buffer.concat([size, value]);
  };
  const publicKey = 'ssh-ed25519 ' + Buffer.concat([field(Buffer.from('ssh-ed25519')), field(randomBytes(32))]).toString('base64');
  const runnerToken = 'scp_runner_' + randomBytes(32).toString('base64url');
  const instance = randomUUID();
  const profile = { provider: 'gcp', region: 'us-central1', gpu: 'l4', instanceType: 'g2-standard-4',
    cards: 1, vram: 24, hourlyMicros: 1_000_000, workstation: { diskGb: 50 },
    trustedImages: ['example.test/image@sha256:' + 'a'.repeat(64)] };
  const workstation = sshWorkstationHandlers(db.db);
  registerErrors(app);
  registerMarketplace(app, db.db, { workstation: workstation.start });
  registerSessions(app, db.db, { workstation });
  registerRunnerProtocol(app, db.db);
  async function actor() {
    const [org] = await db.db.insert(organizations).values({ name: 'SSH workstation test' }).returning();
    const [user] = await db.db.insert(users).values({ orgId: org.id, email: randomUUID() + '@example.test' }).returning();
    orgs.push(org.id);
    actors.push(user.id);
    const token = randomBytes(32).toString('hex');
    await db.db.insert(browserSessions).values({ userId: user.id, digest: digest(token), expiresAt: new Date(Date.now() + 600_000) });
    return '__Host-scope-session=' + token;
  }
  const view = (method, url, cookie, payload) => app.inject({ method, url, headers: { origin, cookie }, payload });
  let c;
  try {
    const owner = await actor(), other = await actor();
    [c] = await db.db.insert(cloudConnections).values({
      orgId: orgs[0], name: 'Dedicated GCP', provider: profile.provider, region: profile.region,
      account: 'customer', runnerDigest: digest(runnerToken),
    }).returning();
    const runner = (path, payload, token = runnerToken) => app.inject({
      method: 'POST', url: '/runners/' + c.id + path, headers: { authorization: 'Bearer ' + token }, payload,
    });
    const poll = () => runner('/poll', { ...profile, ready: true, instance });
    expect((await poll()).statusCode).toBe(200);
    const market = (await view('GET', '/marketplace', owner)).json();
    const offer = market.groups.flatMap(g => g.options).find(o => o.launch === 'workstation');
    expect(offer.accessModes).toEqual(['ssh']);
    const start = (key = publicKey, cookie = owner) => view('POST', '/sessions/start', cookie, {
      offerId: offer.id, maxHourlyUsd: 1, accessMode: 'ssh', publicKey: key,
    });
    expect((await start('ssh-ed25519 AAAA')).statusCode).toBe(400);
    expect((await start(publicKey, other)).statusCode).toBe(404);
    const created = await start();
    expect(created.statusCode).toBe(202);
    expect(created.body).not.toContain(publicKey);
    const id = created.json().session.id, path = '/sessions/workstation/' + id, event = '/workstations/' + id;
    expect((await poll()).json().workstations[0]).toMatchObject({ publicKey, status: 'starting' });
    expect((await runner(event, { state: 'claim' }, 'invalid')).statusCode).toBe(401);
    expect((await runner(event, { state: 'claim' })).json()).toEqual({ claimed: true });
    expect((await runner(event, { state: 'claim' })).json()).toEqual({ claimed: false });
    expect((await runner(event, { state: 'running', host: '203.0.113.10' })).statusCode).toBe(200);
    expect((await view('GET', path, other)).statusCode).toBe(404);
    const details = (await view('GET', path, owner)).json();
    expect(details.access).toMatchObject({ sshHost: '203.0.113.10', sshUser: 'ubuntu', sshPort: 22 });
    expect(details.access.forwardCommand).toContain('127.0.0.1:8188:127.0.0.1:8188');
    expect(details.access.uploadCommand).toContain('project.blend');
    expect((await view('POST', path + '/stop', owner)).json().session.status).toBe('stopping');
    expect((await poll()).json().workstations[0].status).toBe('stopping');
    expect((await runner(event, { state: 'stopped' })).statusCode).toBe(200);
    expect((await view('GET', path, owner)).json()).toMatchObject({ session: { status: 'stopped' }, access: null });
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    if (actors.length) {
      await db.db.delete(sshWorkstations).where(inArray(sshWorkstations.userId, actors));
      await db.db.delete(browserSessions).where(inArray(browserSessions.userId, actors));
      await db.db.delete(users).where(inArray(users.id, actors));
    }
    if (c) await db.db.delete(cloudConnections).where(eq(cloudConnections.id, c.id));
    if (orgs.length) await db.db.delete(organizations).where(inArray(organizations.id, orgs));
    await db.close();
  }
});
